# Platform Fees

Wraith tells every client what to charge and where to send it via `GET /fees`.
The fee is collected on-chain, in the same transaction as the user's own
payment — the money never passes through wraith. Putting the amount on the
server rather than in the app means a waiver, a promotion, or a correction
takes effect immediately, without a build or an app update.

---

## Routes

### `GET /fees`

Returns the current fee for each configured asset. The response is always
`200 OK`. When nothing is configured the body signals that fees are disabled
rather than returning a 404, so a client can tell "no fee today" from "this
backend is too old to know about fees".

**Query parameter**

| Parameter | Type   | Description |
|-----------|--------|-------------|
| `amount`  | string | The amount being sent, as a decimal with up to 7 places. When present, the fee is computed for that amount. When absent, the floor is returned — this is what clients too old to send an amount will charge. |

**Response — fees disabled**

```json
{
  "enabled": false,
  "fees": {}
}
```

**Response — fees enabled (percent mode, with `?amount=10`)**

```json
{
  "enabled": true,
  "fees": {
    "USDC": {
      "amount": "0.05",
      "assetCode": "USDC",
      "assetIssuer": "<ISSUER_ACCOUNT_PLACEHOLDER>",
      "destination": "<FEE_DESTINATION_ACCOUNT_PLACEHOLDER>",
      "percent": "0.5",
      "min": "0.02",
      "max": "5"
    }
  }
}
```

**Response — fees enabled (flat mode)**

```json
{
  "enabled": true,
  "fees": {
    "XLM": {
      "amount": "0.1",
      "assetCode": "XLM",
      "assetIssuer": null,
      "destination": "<FEE_DESTINATION_ACCOUNT_PLACEHOLDER>"
    }
  }
}
```

The `destination` is always a classic `G…` account; Stellar Asset Contracts
cannot receive a classic payment operation.

---

### `GET /fees/report`

Returns what was quoted per UTC day and asset, and under which policies.
Requires the bearer token configured in `VEIL_FEE_REPORT_TOKEN`. Without that
variable set the route answers `503`.

**Request headers**

```
Authorization: Bearer <VEIL_FEE_REPORT_TOKEN>
```

**Query parameters**

| Parameter | Type   | Default | Description |
|-----------|--------|---------|-------------|
| `from`    | string | today   | Start date, `YYYY-MM-DD` (UTC). |
| `to`      | string | `from`  | End date, `YYYY-MM-DD` (UTC). The range is inclusive and covers at most 92 days. |

**Response (200)**

```json
{
  "network": "testnet",
  "from": "2026-01-01",
  "to": "2026-01-01",
  "alarmPercent": 10,
  "days": [
    {
      "date": "2026-01-01",
      "assets": [
        {
          "assetCode": "USDC",
          "assetIssuer": "<ISSUER_ACCOUNT_PLACEHOLDER>",
          "quotes": 42,
          "feesQuoted": "2.1",
          "alarms": 0,
          "policyIds": ["<policy-id-hex>"],
          "collected": "2.1"
        }
      ]
    }
  ],
  "policies": {
    "<policy-id-hex>": {
      "firstSeenAt": "2026-01-01T00:00:00.000Z",
      "policy": {
        "mode": "percent",
        "assetCode": "USDC",
        "assetIssuer": "<ISSUER_ACCOUNT_PLACEHOLDER>",
        "destination": "<FEE_DESTINATION_ACCOUNT_PLACEHOLDER>",
        "percent": "0.5",
        "min": "0.02",
        "max": "5",
        "amount": null
      }
    }
  }
}
```

`collected` is what the fee destination actually received in that asset that
day, according to the indexed transfers — or `null` when the asset is not
indexed by this deployment (which is not the same thing as zero).

---

## Configuration variables

| Variable | Default | Meaning | Malformed / absent |
|---|---|---|---|
| `VEIL_FEE_DESTINATION` | — | Fee recipient account (`G…`). Required; without a valid classic address fees are disabled entirely. | Fees disabled. |
| `VEIL_FEE_PERCENT` | — | Fee rate as a percentage (e.g. `0.5` for 0.5%). Must be greater than 0 and at most 100. When set, the fee scales with `?amount=`. | Treated as not set; falls back to flat `VEIL_FEE_AMOUNT`. |
| `VEIL_FEE_AMOUNT` | — | Flat fee for the configured issued asset (default USDC), in whole asset units. Used when `VEIL_FEE_PERCENT` is not set, or as the floor when it is. | That asset's fee disabled. |
| `VEIL_FEE_MIN` | — | Minimum fee for the issued asset, in whole units. When `VEIL_FEE_PERCENT` is set and the computed fee is below this, the floor is charged instead. | No floor. |
| `VEIL_FEE_MAX` | — | Cap on the issued asset fee, in whole units. The computed fee is never more than this. | No cap. |
| `VEIL_FEE_ASSET_CODE` | `USDC` | Issued asset code. | Falls back to `USDC`. |
| `VEIL_FEE_ASSET_ISSUER` | — | Issuer account of the issued asset (`G…`). Without a valid address, the issued-asset fee is disabled. | That asset's fee disabled. |
| `VEIL_FEE_AMOUNT_XLM` | — | Flat fee in native XLM. | XLM fee disabled. |
| `VEIL_FEE_MIN_XLM` | — | Minimum XLM fee. | No floor for XLM. |
| `VEIL_FEE_MAX_XLM` | — | Cap on XLM fee. | No cap for XLM. |
| `VEIL_FEE_ALARM_PERCENT` | `10` | Log an alarm when a quoted fee exceeds this percentage of the sent amount. Must be a positive number ≤ 100. | Falls back to `10`. |
| `VEIL_FEE_REPORT_TOKEN` | — | Bearer token that guards `GET /fees/report`. Without it the route answers 503. | Route disabled (503). |

A malformed setting disables only that asset's fee rather than stopping the
service. The goal is that a typo in one setting does not silently apply the
wrong fee to another asset.

---

## How the fee is computed

### Percent mode (`VEIL_FEE_PERCENT` is set)

The fee is computed entirely in integer arithmetic (no floating point):

1. **Compute** `floor(sent × percent / 100)`, rounded down to 7 decimal places
   (Stellar's smallest unit).
2. **Cap** at `VEIL_FEE_MAX` if set.
3. **Floor** at `VEIL_FEE_MIN` (or `VEIL_FEE_AMOUNT` when `VEIL_FEE_MIN` is
   not set) if set.

Rounding is always down: on a charge the user did not ask for, the remainder
belongs to the user.

**Worked examples** (percent = 0.5%, floor = 0.02, cap = 5):

| Sent | Raw (0.5%) | After floor | After cap | Charged | Basis |
|------|-----------|-------------|-----------|---------|-------|
| 1 | 0.005 | 0.02 | 0.02 | **0.02** | `floor` |
| 10 | 0.05 | 0.05 | 0.05 | **0.05** | `percent` |
| 1000 | 5 | 5 | 5 | **5** | `percent` |
| 2000 | 10 | 10 | 5 | **5** | `cap` |
| *(no amount)* | — | 0.02 | — | **0.02** | `no_amount` |

### Flat mode (`VEIL_FEE_PERCENT` is not set)

The fee is `VEIL_FEE_AMOUNT` exactly, regardless of the amount being sent.
Basis is `flat`.

---

## Fee basis values

The `basis` field in the fee ledger records which rule decided the charge:

| Value | Meaning |
|-------|---------|
| `percent` | The computed percent fell between floor and cap. |
| `floor` | The percent came out below the floor; the floor was charged. |
| `cap` | The percent came out above the cap; the cap was charged. |
| `flat` | Flat mode: `VEIL_FEE_PERCENT` is not set. |
| `no_amount` | The client sent no `?amount=`; the floor was returned. |

---

## Waiving the fee

To waive the fee for all assets, unset `VEIL_FEE_DESTINATION` (or set it to an
empty string). `GET /fees` will return `{ "enabled": false, "fees": {} }`.

To waive the fee for one asset only, unset its amount/issuer variable so that
asset's entry is omitted from the response.

To confirm the change took effect, call `GET /fees` and verify the response
matches the expected configuration. Because the endpoint is `no-store` (never
cached), the response always reflects the current environment.

---

## Why the amount comes from the server

An amount compiled into the app can only be changed by building, shipping and
waiting for every installed version to update. A waiver, a promotion, or a
correction then costs days. As an environment variable on the server, the same
change takes effect the next time `GET /fees` is called — without a build or a
deploy.
