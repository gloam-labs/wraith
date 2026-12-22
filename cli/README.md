# @veil/wraith-cli

Command-line interface for **Wraith** — the Soroban incoming token transfer indexer for Stellar networks.

---

## Table of Contents

- [Overview](#overview)
- [Installation](#installation)
- [Configuration](#configuration)
  - [API Endpoint Resolution](#api-endpoint-resolution)
  - [Network Selection](#network-selection)
  - [Request Timeout](#request-timeout)
- [Error Handling & Diagnostics](#error-handling--diagnostics)
- [Commands & Usage](#commands--usage)
  - [`transfers`](#transfers)
  - [`summary`](#summary)
  - [`watch`](#watch)
  - [`webhooks`](#webhooks)
- [Development & Testing](#development--testing)

---

## Overview

The Wraith CLI provides direct command-line access to indexed Soroban SEP-41/CAP-67 token transfer events, account aggregates, real-time WebSocket event streams, and webhook subscription management.

---

## Installation

```bash
cd cli
npm install
npm link # or execute directly with ./bin/wraith.js
```

---

## Configuration

### API Endpoint Resolution

The CLI requires a configured Wraith API base URL. It does **not** silently default to an arbitrary remote host.

Configure the URL via command-line option or environment variable:

```bash
# Via CLI flag (takes highest precedence)
wraith --url http://localhost:3000 transfers -a G...

# Via environment variable
export WRAITH_URL=http://localhost:3000
wraith transfers -a G...
```

If no URL is configured, the CLI exits with status code `1` and prints an informative setup guide:

```text
Error: No Wraith API URL configured.
Set the WRAITH_URL environment variable or pass --url <url>.
Example: export WRAITH_URL=http://localhost:3000
For local development, use http://localhost:3000.
```

### Network Selection

Select the target Stellar network using `--network` / `-n` or the `WRAITH_NETWORK` environment variable.

- **Supported networks:** `testnet`, `mainnet`
- **Default:** `testnet`

```bash
# Query on mainnet
wraith -n mainnet transfers -a G...

# Or configure in environment
export WRAITH_NETWORK=mainnet
wraith transfers -a G...
```

The CLI passes the network selection as a `?network=<network>` URL query parameter and sends the `X-Network: <network>` HTTP header on API requests.

### Request Timeout

Configure the HTTP request timeout in seconds using `--timeout` or the `WRAITH_TIMEOUT` environment variable (default: `15` seconds).

```bash
wraith --timeout 30 transfers -a G...
```

---

## Error Handling & Diagnostics

The CLI provides transparent diagnostics for API errors, rate limits, and network connectivity issues:

- **HTTP Status Codes:** API errors (e.g., 400 Bad Request, 404 Not Found, 500 Internal Server Error) display the status code and server-returned error message.
- **Rate Limits (HTTP 429):** Explicitly informs the user that rate limits were reached and advises waiting before retrying.
- **Network Failures:** Shows the target URL and detailed connection status (e.g., connection refused, host resolution failure).
- **Timeouts:** Clearly reports that the request timed out at the target endpoint.

---

## Commands & Usage

### Global Options

```text
-u, --url <url>                    Wraith API base URL (overrides WRAITH_URL)
-n, --network <testnet|mainnet>    Stellar network (testnet or mainnet, overrides WRAITH_NETWORK)
--timeout <seconds>                Request timeout in seconds (default: 15, overrides WRAITH_TIMEOUT)
-V, --version                      Output version number
-h, --help                         Display help
```

---

### `transfers`

Query indexed token transfer events for a Stellar account.

```bash
wraith transfers -a <address> [options]
```

#### Options:

- `-a, --account <address>` *(required)*: Stellar `G...` address to query.
- `-c, --contract <id>`: Filter by token contract ID (`C...`).
- `-d, --direction <type>`: Transfer direction (`incoming`, `outgoing`, or `all`, default: `all`).
- `--from-ledger <num>`: Filter from a specific ledger sequence.
- `--to-ledger <num>`: Filter to a specific ledger sequence.
- `--from-date <date>`: Filter from an ISO 8601 date (e.g. `2026-01-01`).
- `--to-date <date>`: Filter to an ISO 8601 date.
- `--event-type <types>`: Comma-separated event types (`transfer`, `mint`, `burn`, `clawback`).
- `--limit <limit>`: Page size limit (default: 50, max: 200).
- `--offset <offset>`: Pagination offset (default: 0).
- `--json`: Output raw machine-readable JSON (preserves full, untruncated Stellar addresses and transaction hashes).

#### Examples:

```bash
# Query recent transfers in formatted table
wraith transfers -a GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF

# Filter incoming USDC transfers on mainnet
wraith -n mainnet transfers \
  -a GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF \
  -c CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF \
  -d incoming

# Output raw JSON
wraith transfers -a GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF --json
```

---

### `summary`

Display an aggregated token flow summary for an account over a timeframe.

```bash
wraith summary <address> [options]
```

#### Options:

- `-c, --contract <id>`: Filter summary for a specific token contract ID (`C...`).
- `--from-date <date>`: Aggregate transfers from ISO 8601 date.
- `--to-date <date>`: Aggregate transfers up to ISO 8601 date.
- `--json`: Output raw machine-readable JSON.

#### Examples:

```bash
# Table view
wraith summary GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF

# JSON output for automated ingestion
wraith summary GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF --json
```

---

### `watch`

Stream live incoming and outgoing transfer events for a Stellar account via WebSockets.

```bash
wraith watch <address> [options]
```

#### Options:

- `-c, --contract <id>`: Filter live events by token contract ID (`C...`).
- `--json`: Output incoming events as JSON lines (NDJSON).

#### Features:

- Automatically maps `http://` / `https://` base URLs to `ws://` / `wss://`.
- Implements exponential backoff reconnection (1s, 2s, 4s... capped at 30s) if the connection drops.
- Clean teardown and graceful socket shutdown on `SIGINT` (Ctrl+C).

#### Examples:

```bash
# Live formatted stream
wraith watch GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF

# Filter contract with NDJSON output piped to jq
wraith watch GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF \
  -c CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF \
  --json | jq .
```

---

### `webhooks`

Manage webhook endpoints registered on the indexer.

```bash
wraith webhooks <subcommand>
```

#### Subcommands:

```bash
# List all registered webhooks
wraith webhooks list [--json]

# Register a webhook for an account
wraith webhooks create <url> <address> [--contract <id>] [--events <transfer,mint>]

# Delete a webhook registration
wraith webhooks delete <id>
```

---

## Development & Testing

The CLI package uses the native Node.js test runner (`node:test` and `node:assert/strict`), requiring zero external test runners or transpilation steps.

```bash
cd cli
npm test
```
