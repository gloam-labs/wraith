# Portfolio Dashboard Example

A lightweight React + TypeScript + Vite portfolio tracker demonstrating how to connect to the Wraith REST API using plain `fetch`.

This example is the companion code for the [Portfolio Tracker Recipe](../../docs/cookbook/portfolio.md).

## What it Shows

1. **Indexed Token Holdings (`GET /summary/:address`):**
   - Displays summary cards for tokens touched by the account.
   - Shows **Indexed Net Flow** (`displayNetFlow`), calculated as total received (`displayTotalReceived`) minus total sent (`displayTotalSent`) across ledgers indexed by Wraith.
   - **Note on Balances:** Net flow represents transfer activity over the indexed history window. It is not an on-chain ledger balance query (see `src/api/accounts.ts` for architectural details).

2. **Recent Transfers (`GET /transfers/address/:address`):**
   - Chronological table of token transfers involving the target address.
   - Badges indicate direction and event type:
     - `↓ IN`: incoming transfer from another address.
     - `↑ OUT`: outgoing transfer to another address.
     - `↓ MINT`: token issuance where sender (`fromAddress`) is `null`.
     - `↑ BURN`: token burn or clawback where destination (`toAddress`) is `null`.
   - Cursor-based pagination: displays a **Load more transfers** button powered by `nextCursor` when `hasMore` is true.

3. **API Error Reporting:**
   - Surfaces server-provided error messages directly from the Wraith API JSON response (`error` field) whenever a request fails.

## Prerequisites

Run the Wraith backend locally with seeded test fixtures:

```bash
# In the repository root
npm install
npm run db:seed
npm run dev
```

By default, the Wraith backend serves on `http://localhost:3000`.

## Configuration

The dashboard reads `VITE_API_URL` to locate the Wraith backend, falling back to `http://localhost:3000` when unset.

To configure a custom URL, copy `.env.example` to `.env`:

```bash
cp .env.example .env
```

```env
VITE_API_URL=http://localhost:3000
```

## Running the Example

Navigate to this directory and start the Vite development server:

```bash
cd examples/portfolio-dashboard
npm install
npm run dev
```

Open `http://localhost:5173` in your browser.

## Test Addresses

The dashboard loads with test fixture `ALICE` from `src/fixtures.ts`. You can search any valid 56-character Stellar public key starting with `G`, such as:

- **ALICE:** `GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF`
- **BOB:** `GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBWWHF`
- **CAROL:** `GCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCWWHF`

## Building for Production

Compile TypeScript and build the static assets with:

```bash
npm run build
```
