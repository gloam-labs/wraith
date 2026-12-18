# Runbook: Stellar Testnet Reset & Cursor-Ahead Remediation

This runbook covers how to recognise, diagnose, and remediate an indexer cursor that is ahead of the chain tip after a network reset.

---

## 1. Background

The Stellar test network (`testnet`) is periodically wiped and restarted from genesis (ledger sequence 1). When this happens, ledger sequences on the chain start over, but wraith's database retains the last indexed ledger sequence from the pre-reset network (often in the millions).

A similar situation can occur if:
- An RPC URL is accidentally pointed at a different network or chain fork.
- A database dump from another environment (e.g. mainnet or a prior testnet) is restored without resetting indexer state.

### Why the indexer does not automatically fix this

Moving the cursor backwards automatically would mix rows from the old chain with rows from the new chain under the same `network` identifier. Furthermore, deleting historical transaction rows is a destructive, irreversible operation that should never be triggered autonomously by a background polling loop.

When the indexer detects that its cursor is ahead of the tip by more than `CURSOR_AHEAD_MARGIN_LEDGERS` (default: 10):
1. It halts ingestion on that network loop (loop sleeps and retries next cycle).
2. It sets the Prometheus gauge `indexer_cursor_ahead_ledgers{network="<net>"}` to `cursor - tip`.
3. It emits a throttled structured error log via `logger.error("indexer.cursor_ahead", { network, cursor, tip, aheadBy })`.
4. `/readyz` (and health checks) report `indexerCaughtUp: false` and `status: "degraded"` because lag is negative.

---

## 2. Recognising the State

### Metric
Prometheus query:
```promql
indexer_cursor_ahead_ledgers > 0
```
In normal operation, this gauge is `0`. A positive value indicates how many ledgers ahead of the tip the indexer cursor currently sits.

### Logs
Structured error logs:
```json
{
  "level": "error",
  "event": "indexer.cursor_ahead",
  "network": "testnet",
  "cursor": 5123400,
  "tip": 120,
  "aheadBy": 5123280,
  "message": "Indexer cursor (5123400) is ahead of chain tip (120) on network testnet. A chain reset may have occurred."
}
```

### Health Endpoint
Calling `GET /readyz` returns HTTP 200 with:
```json
{
  "ok": true,
  "status": "degraded",
  "checks": {
    "db": true,
    "rpc": true,
    "indexerCaughtUp": false
  },
  "stale": true
}
```

---

## 3. Operator Remediation Steps

### Option A: Clean State Reset (Recommended for Testnet Resets)

Because a testnet reset implies an entirely new chain history, the cleanest approach is to reset all indexed events and summary state for the affected network.

1. **Stop the indexer process** or disable the affected network (`NETWORKS=mainnet`).
2. **Purge affected network tables**:
   ```sql
   BEGIN;
   DELETE FROM wraith."TokenTransfer" WHERE network = 'testnet';
   DELETE FROM wraith."NftTransfer" WHERE network = 'testnet';
   DELETE FROM wraith."HostFnLog" WHERE network = 'testnet';
   DELETE FROM wraith."LpShareTransfer" WHERE network = 'testnet';
   DELETE FROM wraith."AccountSummary" WHERE network = 'testnet';
   DELETE FROM wraith."IndexerState" WHERE network = 'testnet';
   COMMIT;
   ```
3. **Restart the indexer**:
   - The indexer will detect no prior DB state and resume from `tip - TIP_LAG` (or from `START_LEDGER_TESTNET` if specified).

---

### Option B: Using `rollbackToLedger(targetLedger, network)`

Wraith provides a built-in helper `rollbackToLedger` in `src/db.ts`:

```ts
await rollbackToLedger(0, "testnet");
```

#### What `rollbackToLedger` does:
- Deletes rows where `ledger > targetLedger` from:
  - `TokenTransfer`
  - `NftTransfer`
  - `HostFnLog`
  - `LpShareTransfer`
- Upserts `IndexerState` to set `lastIndexedLedger: targetLedger`.

#### What `rollbackToLedger` leaves behind:
- **`AccountSummary` is NOT touched** by `rollbackToLedger`. If balances or transfer counts were aggregated for accounts on the old testnet, those aggregated rows will remain in `AccountSummary`.
- Therefore, if using `rollbackToLedger` after a full chain reset, the operator must **manually purge `AccountSummary`**:
  ```sql
  DELETE FROM wraith."AccountSummary" WHERE network = 'testnet';
  ```

---

## 4. Verification

After applying remediation:
1. Verify `GET /readyz` returns `"status": "healthy"` and `"indexerCaughtUp": true`.
2. Verify Prometheus metric `indexer_cursor_ahead_ledgers{network="testnet"}` drops to `0`.
3. Verify indexer logs show normal ingestion resuming:
   ```
   [indexer/testnet] Ingested ledgers ...
   ```
