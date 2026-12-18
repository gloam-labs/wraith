# Runbook: Testnet Resets & Cursor Ahead of Tip

## Context

The Stellar test network is wiped and restarted from time to time, resetting ledger numbers back to sequence 1. Wraith's saved cursor (`IndexerState.lastIndexedLedger`) does not reset on its own.

A similar symptom occurs on any network if the RPC URL is pointed at a different chain by mistake, or if a database snapshot from another environment is restored without updating the cursor.

## Recognizing the State

1. **Prometheus Metric:**
   `indexer_cursor_ahead_ledgers{network}` is non-zero (reports the positive ledger delta `cursor - tip`). In normal operation, this metric is always `0`.

2. **Structured Error Log:**
   Every 5 minutes, an error event is emitted:
   ```json
   {
     "level": "error",
     "event": "indexer.cursor_ahead",
     "network": "testnet",
     "cursor": 15234567,
     "tip": 1204
   }
   ```

3. **Readiness Probe (`GET /readyz`):**
   Reports `checks.indexerCaughtUp: false` because `lag = latest - lastIndexed` is negative.

## Operator Remediation

The indexer **never moves its cursor backwards automatically and never deletes rows on its own**. Doing so would interleave rows from the old chain and the new chain under the same network partition.

### Why `rollbackToLedger` Is Not Sufficient for Wipes

`rollbackToLedger(targetLedger, network)` in `src/db.ts` removes rows with `ledger > targetLedger` from:
- `TokenTransfer`
- `NftTransfer`
- `HostFnLog`
- `LpShareTransfer`
and rewinds `IndexerState.lastIndexedLedger`.

However, **it does not touch `AccountSummary`**. After a network reset, all account balances from the old chain become invalid. Leaving `AccountSummary` untouched would report phantom balances that no longer exist on-chain.

### Recommended Recovery Procedure

1. Confirm the reset using Horizon or RPC `getLatestLedger`.
2. Stop the indexer container/service.
3. Purge the wiped network's records from the database:
   ```sql
   DELETE FROM "TokenTransfer" WHERE network = 'testnet';
   DELETE FROM "NftTransfer" WHERE network = 'testnet';
   DELETE FROM "HostFnLog" WHERE network = 'testnet';
   DELETE FROM "LpShareTransfer" WHERE network = 'testnet';
   DELETE FROM "AccountSummary" WHERE network = 'testnet';
   DELETE FROM "IndexerState" WHERE network = 'testnet';
   ```
4. Restart Wraith. Without an existing cursor in `IndexerState`, it will resume near the new tip or from `START_LEDGER_TESTNET=1` if configured.
