# Route Caching Policy and Stale-Read Semantics

Every route in Wraith handles caching in one of three ways: **cached with a TTL**,
**explicitly `no-store`**, or **neither** (direct database reads or streaming pass-through).

This document lists every route group, its treatment, the reason for that treatment in
the code, and the rule for new routes.

---

## Route Groups Inventory

| Route Group | Prefix / Pattern | Treatment | Mechanism & Headers | Reason |
| :--- | :--- | :--- | :--- | :--- |
| **Popular Assets** | `/assets/popular` | **Cached with a TTL** | Redis `cacheMiddleware` (`CACHE_TTL_POPULAR_MS`, default 60s); sets `X-Cache: HIT \| MISS \| BYPASS` | Aggregation rollup over historical transfers. Thousands of identical queries per hour tolerate a minute of staleness. |
| **Fuzzy Search** | `/search` | **Cached with a TTL** | Redis `cacheMiddleware` (`CACHE_TTL_SEARCH_MS`, default 15s); sets `X-Cache: HIT \| MISS \| BYPASS` | Autocomplete across accounts, assets, and contracts. Short TTL absorbs burst typing while discovering new indexed entities quickly. |
| **Data Bundles** | `/ngn/bills/data-bundles` | **Cached with a TTL** | `Cache-Control: public, max-age=300` (5 minutes) | Telecom data bundle catalogue items change rarely and carry fixed prices, unlike airtime or live exchange rates. |
| **Naira Rails (NGN)** | `/ngn/*` (onramp, KYC, orders, bills) | **`no-store`** | Explicit `res.setHeader("Cache-Control", "no-store")` per handler | Financial money rails. A client reading a cached exchange rate or order state reads expired pricing or misjudges payment state. |
| **Offramp Rails** | `/offramp/availability`, `/offramp/orders/*` | **`no-store`** | Explicit `res.setHeader("Cache-Control", "no-store")` | `/availability` gates client CTA (a cached 200 during an outage offers cash-out that fails with 503). Order lookups return credentials and live settlement state. |
| **Offramp Rate** | `/offramp/rate` | **Internal Short Cache** | In-memory per-coin cache (`RATE_CACHE_MS = 20s`), sets `indicative: true` in body | Indicative sell rate against Linq `/b2b/rate`. Absorbs screen-open bursts to protect shared provider rate limits without binding the order price. |
| **Protocol Fees** | `/fees`, `/fees/report` | **`no-store`** | Explicit `res.setHeader("Cache-Control", "no-store")` | Send fees must match the active server configuration; a stale fee shown to a user is a fee they did not agree to pay. `/report` serves live collected revenue. |
| **Ops Surface** | `/ops/failures` | **`no-store`** | Explicit `res.setHeader("Cache-Control", "no-store")` | Operator diagnostic surface. An engineer triaging an active incident must see fresh failure records, not a cached view from before the outage. |
| **Accounts** | `/accounts/*` | **Neither** | Direct PostgreSQL query | Ledger balance and transfer history update with each indexed block; queries hit PostgreSQL directly. |
| **Transfers & Contracts** | `/transfers/*`, `/contracts/*`, `/summary/*` | **Neither** | Direct PostgreSQL query | Primary query API for indexed ledger entities. No HTTP response caching; state changes advance with indexed ledgers. |
| **System & Health** | `/status`, `/readyz`, `/livez`, `/tokens` | **Neither** | Real-time process & DB checks | Health probes and token lists reflect current process memory, indexer cursors, and Redis connection state. |
| **Data Exports** | `/transfers.csv`, `/transfers.parquet` | **Neither** | Chunked streaming (`Transfer-Encoding: chunked`) | Large downloads streamed directly from cursor iterations. Caching would buffer unbounded disk/memory. |
| **Webhook Subscriptions** | `/webhooks/*` | **Neither** | Application DB operations | Internal subscription management and delivery logs; independent of ledger indexing. |
| **Raw Webhooks & Discord** | `/webhooks/linq`, `/discord/interactions` | **Neither** | Raw body pass-through | Handlers verify HMAC-SHA256 and Ed25519 signatures on unparsed request bytes. Responses are immediate acknowledgments. |
| **Discord Linking** | `/discord/link/*` | **Neither** | Application DB operations | One-time ephemeral verification codes to link wallets to Discord IDs. |
| **GraphQL** | `/graphql` | **Neither** | POST queries (persisted queries in production) | Dynamic GraphQL transfer and summary queries executed on demand. |
| **Stealth Announcements** | `/stealth/announcements` | **Neither** | Direct PostgreSQL query | Ephemeral announcements feed queried by ledger range and view tag. |
| **Candles (OHLC)** | `/candles/*` | **Neither** | Direct PostgreSQL query | Aggregated bucketed trade volumes read from database views. |

---

## The Redis Response Cache (`cacheMiddleware`)

The opt-in Redis response cache is implemented in `src/cache/redis.ts` and mounted in
`src/api/routes.ts`.

1. **Opt-in and Degrades Cleanly:** Caching is disabled by default (`CACHE_ENABLED=false`). When
   disabled or if Redis is unreachable, the middleware degrades to a transparent pass-through. The
   application never depends on Redis availability to serve responses.
2. **Mounted Routes and TTLs:**
   - `/assets` (via `createPopularAssetsRouter`): Configured by `CACHE_TTL_POPULAR_MS` (default 60,000 ms).
   - `/search` (via `createSearchRouter`): Configured by `CACHE_TTL_SEARCH_MS` (default 15,000 ms).
3. **Cache Invariants:**
   - **Network isolation:** Keys incorporate `req.network` (e.g. `GET:testnet:...` vs `GET:mainnet:...`), ensuring testnet and mainnet entries never collide even if headers or query parameters match.
   - **Query sorting:** Query parameters are sorted alphabetically so that `?a=1&b=2` and `?b=2&a=1` resolve to the same cache key.
   - **Bypass header:** Clients can send `X-No-Cache` to force a fresh origin fetch; the fresh response is written back to Redis with `X-Cache: BYPASS`.
   - **Status tracking:** Successful reads return `X-Cache: HIT`, misses return `X-Cache: MISS`.

---

## Stale-Read Middleware & Ledger Staleness Markings

The stale-read middleware is implemented in `createStaleReadMiddleware` (`src/api/middleware.ts`).
When an indexer is stopped or a Soroban RPC node is unreachable, the middleware attaches:
- `X-Data-Stale: true`
- `X-As-Of-Ledger: <lastIndexedLedger>`
- `X-Indexer-Running: false` (if the indexer process is halted)
- JSON body fields: `{ stale: true, as_of_ledger: ..., indexer_running: false }`

### Why the Middleware Uses an Explicit Allowlist (`INDEXED_DATA_PATHS`)

The middleware operates from an explicit allowlist (`INDEXED_DATA_PATHS`), **never from an
exclusion list**. The routes in `INDEXED_DATA_PATHS` are:
```typescript
const INDEXED_DATA_PATHS = [
  "/status",
  "/readyz",
  "/transfers",
  "/summary",
  "/accounts",
  "/assets",
  "/search",
  "/nfts",
  "/host-fn",
  "/tokens",
  "/graphql",
  "/transfers.csv",
  "/transfers.parquet",
];
```

The reasons for this architecture are concrete and derived from operational incidents:
1. **RPC Health vs Non-Ledger Data:** RPC health says nothing about data that was never read
   from the Stellar ledger. `/fees` is computed from environment variables, `/webhooks` and
   `/discord` read internal application records, and `/ops` queries internal error logs. An
   exclusion-based model forced non-ledger endpoints to await an RPC probe before executing.
   On `/fees`, this blocked users in the middle of a checkout payment, only to tell them that
   their calculated fee was "stale" because an external Soroban RPC node was degraded.
2. **False Staleness on Naira Rails (`/ngn`):** An earlier exclusion bug caused `/ngn/onramp/rate`
   to return `{"rate": 1437.45, "stale": true}` for a live exchange rate fetched two seconds
   earlier from the fiat provider.
3. **Semantic Collision:** The `/ngn` router already uses `stale: true` to indicate that Linq
   was unreachable. Allowing the ledger stale-read middleware to inject `stale: true` into NGN
   responses conflated indexer lag with fiat banking provider outages.
4. **Offramp Rails Independence (`/offramp`):** Offramp cash-out orders and indicative rates
   depend on commercial bank settlement, not Soroban smart contract events. A delayed indexer
   does not invalidate a live bank transfer confirmation.

Therefore, routes outside `INDEXED_DATA_PATHS` are never marked stale by the ledger middleware.

---

## Default Caching Policy for New Routes

When adding a new route to Wraith, follow these mandatory rules:

### 1. Money, Rates, Quotes, Orders, and Fees: Default to `no-store`
If an endpoint does any of the following:
- Quotes an asset price, exchange rate, or conversion fee
- Creates, queries, or updates an order state
- Performs KYC or verifies identity/bank accounts
- Reports operator diagnostics or security-sensitive logs

It **MUST** explicitly set:
```typescript
res.setHeader("Cache-Control", "no-store");
```
It must **NOT** be mounted behind `cacheMiddleware`, and must **NOT** be added to
`INDEXED_DATA_PATHS`.

### 2. Read-Heavy Aggregations: Opt-in to `cacheMiddleware`
If an endpoint aggregates large volumes of historical data, receives high query traffic with
frequently identical parameters, and can tolerate 15 to 60 seconds of staleness:
- Mount it with `cacheMiddleware({ ttlMs: ... })`.
- Ensure it respects `X-No-Cache` and does not leak cross-network or authenticated user data.

### 3. Indexed Blockchain Data: Add to `INDEXED_DATA_PATHS`
If an endpoint serves data read directly from the indexed ledger (events, accounts, transactions):
- Do not add HTTP cache headers by default (let responses reflect real-time indexed blocks).
- Add the route prefix to `INDEXED_DATA_PATHS` in `src/api/middleware.ts` so callers are alerted
  via `X-Data-Stale: true` and `as_of_ledger` if RPC synchronization is degraded.
