# Platform Fees and Ledger

Veil charges a small platform fee on transactions. The fee is answered by the
server so clients never need hardcoded numbers compiled into mobile APKs or web
bundles.

The fee is collected on-chain in the same transaction as the user's payment.
Linq does not provide a developer fee deduction mechanism, and funds never pass
through Wraith custody. The `/fees` endpoint instructs client applications what
amount to charge and which destination account to credit.

---

## 1. Endpoints

### 1.1 `GET /fees`

Unauthenticated and uncached (`Cache-Control: no-store`). Returns the active fee
configuration for supported assets.

- **Query Parameters:**
  - `amount` *(optional, string)*: The amount being sent, formatted as a
    positive decimal string (up to 7 decimal places). When provided,
    proportional fees scale with the sent amount. When omitted (or invalid), the
    endpoint answers with the configured floor (`min`, falling back to the flat
    amount), ensuring backward compatibility for legacy clients. In percent mode
    with no floor configured, omitting `amount` omits that asset from `fees`.

#### Example Response (Proportional Mode — `GET /fees?amount=100`)

When `VEIL_FEE_PERCENT` is set, proportional pricing applies to **both** the
issued asset and native XLM (each using its own floor and cap, when configured):

```json
{
  "enabled": true,
  "fees": {
    "USDC": {
      "amount": "0.5",
      "assetCode": "USDC",
      "assetIssuer": "GPLACEHOLDERISSUERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      "destination": "GPLACEHOLDERDESTINATIONAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      "percent": "0.5",
      "min": "0.02",
      "max": "2"
    },
    "XLM": {
      "amount": "0.5",
      "assetCode": "XLM",
      "assetIssuer": null,
      "destination": "GPLACEHOLDERDESTINATIONAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      "percent": "0.5",
      "min": "0.5",
      "max": "20"
    }
  }
}
```

When `VEIL_FEE_PERCENT` is unset, both assets instead operate in flat mode and
each configured entry contains only `amount`, `assetCode`, `assetIssuer`, and
`destination` (no `percent`, `min`, or `max`).

#### Example Response (Disabled or Waived)

When fees are unconfigured or temporarily waived, the route returns `200 OK`
with `enabled: false` (never a `404`), allowing clients to differentiate
deliberate fee waivers from obsolete server deployments:

```json
{
  "enabled": false,
  "fees": {}
}
```

---

### 1.2 `GET /fees/report`

Protected by a Bearer token (`VEIL_FEE_REPORT_TOKEN`). Returns daily aggregates
of quoted fees, triggered alarms, active policy snapshots, and on-chain
collected totals per asset.

- **Headers:**
  - `Authorization: Bearer <VEIL_FEE_REPORT_TOKEN>`
- **Query Parameters:**
  - `from` *(optional, `YYYY-MM-DD`, UTC)*: Start date (inclusive). Defaults to
    today's UTC date.
  - `to` *(optional, `YYYY-MM-DD`, UTC)*: End date (inclusive). Defaults to `from`.
    A report covers at most 92 days (`MAX_REPORT_DAYS`).

#### Status Codes

- `200 OK`: Report generated successfully.
- `400 Bad Request`: Invalid date format or date range exceeding 92 days.
- `401 Unauthorized`: Missing or invalid Bearer token.
- `503 Service Unavailable`: `VEIL_FEE_REPORT_TOKEN` is unset in deployment
  configuration.

#### Example Response

```json
{
  "network": "testnet",
  "from": "2026-11-01",
  "to": "2026-11-02",
  "alarmPercent": 10,
  "days": [
    {
      "date": "2026-11-01",
      "assets": [
        {
          "assetCode": "USDC",
          "assetIssuer": "GPLACEHOLDERISSUERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
          "quotes": 1420,
          "feesQuoted": "412.5",
          "alarms": 3,
          "policyIds": [
            "a1b2c3d4e5f678901234567890abcdef"
          ],
          "collected": "395.2"
        }
      ]
    }
  ],
  "policies": {
    "a1b2c3d4e5f678901234567890abcdef": {
      "firstSeenAt": "2026-10-15T08:00:00.000Z",
      "policy": {
        "mode": "percent",
        "assetCode": "USDC",
        "assetIssuer": "GPLACEHOLDERISSUERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        "destination": "GPLACEHOLDERDESTINATIONAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        "percent": "0.5",
        "min": "0.02",
        "max": "2",
        "amount": null
      }
    }
  }
}
```

---

## 2. Environment Configuration (`VEIL_FEE_*`)

All twelve environment keys governing platform fees and auditing:

| Key | Default | Meaning & Behavior | Failure / Malformed Behavior |
| --- | ------- | ------------------ | ---------------------------- |
| `VEIL_FEE_DESTINATION` | *(none)* | Stellar classic account (`G...`, 56 characters) receiving fee payments. Required to enable any fees. | If unset or not a valid `G...` 56-char address, all fees are disabled (`{ enabled: false, fees: {} }`). |
| `VEIL_FEE_PERCENT` | *(none)* | Proportional fee rate percentage (e.g., `0.5` for 0.5%). Applies to both issued assets and XLM when set. | If $\le 0$, $> 100$, or non-numeric, proportional pricing is ignored and system falls back to flat fee (`VEIL_FEE_AMOUNT`). |
| `VEIL_FEE_AMOUNT` | *(none)* | Flat fee in issued asset units (e.g., `0.1`). Used when `VEIL_FEE_PERCENT` is unset, and acts as fallback floor if `VEIL_FEE_MIN` is omitted. | **Flat mode (`VEIL_FEE_PERCENT` unset):** if unset, non-positive, or $> 7$ decimal places, the issued asset entry is dropped. **Percent mode (`VEIL_FEE_PERCENT` set):** ignored when invalid/missing; `VEIL_FEE_MIN` is used if set, or no floor is applied (entry is still returned for any positive `?amount=` whose fee is $\ge 1$ stroop, and omitted if `?amount=` is absent or rounds down to `0`). |
| `VEIL_FEE_MIN` | *(none)* | Minimum fee floor for proportional issued asset pricing. | If non-positive or $> 7$ decimal places, falls back to `VEIL_FEE_AMOUNT` (or no floor). If the effective floor (`min ?? flat`) strictly exceeds `VEIL_FEE_MAX`, the issued asset entry is dropped and a warning is logged once per process. |
| `VEIL_FEE_MAX` | *(none)* | Maximum fee cap for proportional issued asset pricing. | If non-positive or $> 7$ decimal places, ignored (no cap applied). If strictly below the effective floor (`min ?? flat`), the issued asset entry is dropped and logged once per process. |
| `VEIL_FEE_ASSET_CODE` | `USDC` | Asset code of the issued fee token. | Whitespace-trimmed; defaults to `USDC` if empty. |
| `VEIL_FEE_ASSET_ISSUER` | *(none)* | Issuer account (`G...`) for the issued asset. Required to enable issued asset fees. | If unset or not a valid `G...` address, issued asset fees are dropped (in both flat and percent modes). |
| `VEIL_FEE_AMOUNT_XLM` | *(none)* | Flat fee in native XLM units (e.g., `0.5`). Used when `VEIL_FEE_PERCENT` is unset, and acts as fallback floor if `VEIL_FEE_MIN_XLM` is omitted. | **Flat mode (`VEIL_FEE_PERCENT` unset):** if unset, non-positive, or $> 7$ decimal places, the native XLM entry is dropped. **Percent mode (`VEIL_FEE_PERCENT` set):** ignored when invalid/missing; `VEIL_FEE_MIN_XLM` is used if set, or no floor is applied (XLM still charges the plain percentage for any positive `?amount=` whose fee is $\ge 1$ stroop, and is omitted if `?amount=` is absent or rounds down to `0`). |
| `VEIL_FEE_MIN_XLM` | *(none)* | Minimum fee floor for proportional native XLM pricing. | If non-positive or $> 7$ decimal places, falls back to `VEIL_FEE_AMOUNT_XLM` (or no floor). If the effective floor (`min ?? flat`) strictly exceeds `VEIL_FEE_MAX_XLM`, the XLM entry is dropped and a warning is logged once per process. |
| `VEIL_FEE_MAX_XLM` | *(none)* | Maximum fee cap for proportional native XLM pricing. | If non-positive or $> 7$ decimal places, ignored (no cap applied). If strictly below the effective floor (`min ?? flat`), the XLM entry is dropped and logged once per process. |
| `VEIL_FEE_ALARM_PERCENT` | `10` | Disproportionate fee ceiling percentage. Quotes where `fee / sent > limit` trigger an alarm flag and increment metrics. | If non-numeric, $\le 0$, or $> 100$, defaults to `10`. |
| `VEIL_FEE_REPORT_TOKEN` | *(none)* | Shared secret for `GET /fees/report` Bearer authentication. Constant-time SHA-256 compared. | If unset, `/fees/report` returns `503 not_configured`. |

---

## 3. Fee Calculation Rules & Worked Examples

### 3.1 Exact Stroop Arithmetic

Stellar represents token balances in whole stroops ($1\text{ unit} = 10^7\text{ stroops}$).
Floating-point arithmetic cannot represent base-10 decimals exactly (e.g.,
$4.35 \times 1\%$ in IEEE-754 double floats produces $0.0434999\dots$, undercharging
by one stroop).

Wraith implements exact decimal parsing and arbitrary-precision integer
arithmetic using `BigInt`:

$$\text{stroops} = \left\lfloor \frac{\text{sentDigits} \times \text{percentDigits}}{100} \times 10^{\text{shift}} \right\rfloor$$

### 3.2 Rounding Down

Fee calculation rounds **down** to whole stroops. Rounding is a policy decision
about who absorbs fractional stroops: on an involuntary platform fee, fractional
remainders are never absorbed by the customer.

### 3.3 Worked Examples

Assume policy: `percent = 0.5%`, `min = 0.02`, `max = 1.00`.

1. **Sent Amount: 1.00 USDC**
   - Raw proportional calculation: $1.00 \times 0.5\% = 0.005\text{ USDC}$.
   - Floor check: $0.005 < 0.02$.
   - **Charged Fee:** `0.02 USDC` (Basis: `floor`).

2. **Sent Amount: 100.00 USDC**
   - Raw proportional calculation: $100.00 \times 0.5\% = 0.50\text{ USDC}$.
   - Bounds check: $0.02 \le 0.50 \le 1.00$.
   - **Charged Fee:** `0.5 USDC` (Basis: `percent`).

3. **Sent Amount: 10,000.00 USDC**
   - Raw proportional calculation: $10,000.00 \times 0.5\% = 50.00\text{ USDC}$.
   - Cap check: $50.00 > 1.00$.
   - **Charged Fee:** `1 USDC` (Basis: `cap`).

4. **Sent Amount: 3.33333335 USDC**
   - Raw proportional calculation: $3.33333335 \times 0.5\% = 0.01666666675\text{ USDC}$.
   - Floored to stroop precision (7 decimal places): `0.0166666`.
   - Floor check: $0.0166666 < 0.02$.
   - **Charged Fee:** `0.02 USDC` (Basis: `floor`).

5. **Legacy Client (No `?amount=` Query Parameter)**
   - Older clients do not supply the transaction amount.
   - **Charged Fee:** `0.02 USDC` (Floor returned; Basis: `no_amount`).
   - The floor is the smallest honest amount: undercharging costs the operator,
     whereas overcharging would penalize the user.

---

## 4. The Five Fee Bases (`FeeBasis`)

When a quote is served, the ledger asynchronously records which rule governed the
resulting fee. This preserves auditability even if policies change subsequently:

| Basis | Definition | Audit Meaning in Report |
| ----- | ---------- | ----------------------- |
| `percent` | Proportional fee scaled with sent amount within floor/cap bounds. | Standard proportional fee quote. |
| `floor` | Computed percentage fee was strictly below the minimum floor. | Minimum fee floor applied to protect operator infrastructure costs on micro-sends. |
| `cap` | Computed percentage fee strictly exceeded the maximum cap. | Maximum fee cap applied to keep large sends attractive. |
| `flat` | Constant fee returned because no percentage policy was configured. | Fixed fee configuration active. |
| `no_amount` | Caller omitted `?amount=`; answered with minimum floor. | Legacy client invocation without sent amount. |

---

## 5. Waiving and Updating Fees

### 5.1 How to Waive Fees

To waive fees across **all assets** immediately:
1. Remove or comment out `VEIL_FEE_DESTINATION` in the deployment environment.
2. Restart or reload the application process.

To waive fees for the **issued asset only** (e.g., USDC):
- Unset `VEIL_FEE_ASSET_ISSUER` (works in both flat and percent modes). In flat
  mode (`VEIL_FEE_PERCENT` unset), unsetting `VEIL_FEE_AMOUNT` also drops it.

To waive fees for **native XLM only**:
- **There is no switch to waive XLM alone while `VEIL_FEE_PERCENT` is set.**
  Unsetting `VEIL_FEE_AMOUNT_XLM`, `VEIL_FEE_MIN_XLM`, and `VEIL_FEE_MAX_XLM`
  only removes the XLM floor and cap: `configuredFees` still returns an `XLM`
  entry with no floor and no cap, so XLM senders continue to pay the plain
  percentage whenever `?amount=` is supplied (XLM is omitted only when `?amount=`
  is absent or the computed fee rounds down to `0`).
- Native XLM alone can only be waived in **flat mode** (when `VEIL_FEE_PERCENT`
  is unset) by unsetting `VEIL_FEE_AMOUNT_XLM`.

### 5.2 Verifying Fee Waiver

Verify with curl against the running instance:

```bash
curl -i https://<host>/fees
```

Expected response headers and body:

```http
HTTP/1.1 200 OK
Cache-Control: no-store
Content-Type: application/json; charset=utf-8

{"enabled":false,"fees":{}}
```

---

## 6. Architectural Rationale: Server-Derived vs Client-Hardcoded

1. **Agility and Immediate Corrections:**
   A fee hardcoded in mobile applications (Android APK, iOS app) requires code
   edits, app store review, and user adoption cycles spanning days or weeks. An
   environment-configured policy allows operators to launch fee holidays, adjust
   for network conditions, or correct misconfigurations in seconds.

2. **Asset Denomination Parity:**
   Fees are always charged in the **asset being transferred**. Charging USDC on
   an XLM transfer would require the sender to establish a trustline and maintain
   a secondary balance. If the secondary balance is insufficient, the entire
   payment fails. Denominating the fee in the sent asset guarantees payment
   feasibility: if the user can send the asset, they can pay the fee.

3. **Asynchronous Ledger Resilience:**
   `recordFeeQuotes` executes asynchronously and never blocks or fails the HTTP
   response. An unexpected database hiccup or ledger outage will never interrupt
   a user's payment. Failed ledger writes increment Prometheus metrics
   (`veil_fee_quote_record_failures_total`) to ensure observability.

---

## 7. Test Suite References

All behaviors and mathematical assertions in this document are verified by the
active test suite:

- `src/__tests__/fees.test.ts`:
  - `feeForAmount` exact arithmetic, BigInt scaling, and stroop rounding.
  - Floor and cap boundary enforcement.
  - Float precision counterexamples (`4.35` at 1%, `8.7` at 1%).
  - Deterministic random spread property tests (200 amounts across 7 fee rates).
  - Configured fee parsing, rate bounds ($\le 100\%$), and missing destination handling.
- `src/__tests__/feeLedger.test.ts`:
  - `feeBasis` discrimination across all five basis states.
  - `policyOf` and deterministic SHA-256 `policyId` generation.
  - Alarm triggers and `VEIL_FEE_ALARM_PERCENT` handling.
  - Date range validation (`reportRange`) and 92-day limit.
  - Bearer token authentication and constant-time secret comparison (`sameSecret`).
  - SAC contract resolution and on-chain payment aggregation.
