# Runbook: the saved cursor is ahead of the chain tip

The Stellar test network is wiped and restarted from time to time, and after a
reset its ledger sequences start again from the beginning. wraith's saved
cursor does not. The same displacement appears on any network when an RPC URL
is repointed at a different chain, or when a database copy from another
environment is used.

## Recognising the state

Any one of these says it; all of them appear together:

- One structured error line in the logs, repeated at most every five minutes
  while the state persists:

  ```json
  {"level":"error","event":"indexer.cursor_ahead","network":"testnet","cursorLedger":5842100,"tipLedger":1024,"aheadLedgers":5841076}
  ```

- `indexer_cursor_ahead_ledgers{network="testnet"}` on `/metrics` is non-zero
  (it is zero in normal running).
- `GET /status` for that network reports a **negative** `lagLedgers` and the
  endpoint answers `status: "degraded"`, `stale: true`. A negative lag is not
  "caught up": it means the cursor names ledgers the chain no longer has.
- `GET /readyz` reports `checks.indexerCaughtUp: false` for that network.

The loop itself keeps running and keeps sleeping: the cursor is above
`tip - TIP_LAG`, so it never finds work to do and never indexes. It waits for
the new chain to reach the old ledger number, which takes months.

## Why wraith does not fix it by itself

Moving the cursor backwards and re-indexing would mix rows from the old chain
and the new one under the same `network` value, because both chains number
their ledgers from 1 and a sequence alone no longer identifies a point in
history. Deleting the old rows is a data-loss decision the indexer must not
make unattended. So the loop only reports: it never moves its own cursor
backwards and never deletes rows. The steps below are an operator's.

## Recovery steps

1. **Confirm the displacement is real, not a stale RPC answer.** Ask the
   network's RPC for the latest ledger (`getLatestLedger`) directly and
   compare it with the cursor reported in the log line. A margin of a few
   ledgers is normal — the loop deliberately stays `TIP_LAG` behind, and two
   RPC nodes can briefly disagree — and does not trip the detector, which only
   fires when the cursor is more than ten ledgers above the tip.
2. **Decide what happens to the already-indexed rows.** They belong to the old
   chain and will never be reachable again from the new cursor.
   - Keeping them serves reads, but every ledger-scoped query now spans two
     different chains under one `network`; that is usually worse than losing
     testnet history.
   - Discarding them makes the network's history honest again at the cost of
     the rows.
3. **If discarding:** `rollbackToLedger(targetLedger, network)` in
   `src/db.ts` is the right tool for the row deletion. It is network-scoped —
   rolling testnet back cannot delete mainnet history — and it deletes
   `TokenTransfer`, `NftTransfer`, `HostFnLog` and `LpShareTransfer` rows above
   the target ledger and sets the network's cursor to that ledger in one
   transaction. Run it from a checkout with `DATABASE_URL` and
   `DIRECT_DATABASE_URL` set, targeting the reset chain's current tip:

   ```bash
   npx ts-node -e "import { rollbackToLedger } from './src/db'; rollbackToLedger(1024, 'testnet').then(n => { console.log(n); process.exit(0); });"
   ```

   **What it leaves behind:** it does not touch `AccountSummary`. Summaries
   keep the balances and counts computed from the old chain until they are
   recomputed. Recompute them from the rows that remain with
   `scripts/backfill-account-summaries.ts` after the rollback, or accept the
   summaries as stale for that network until activity updates them.
4. **Restart the loop for that network** (or the process). A fresh start reads
   the corrected cursor; `START_LEDGER_<NETWORK>` also exists if the network
   should resume from an explicit ledger instead.
5. **Verify the state cleared:** the gauge returns to zero, the
   `indexer.cursor_ahead` line stops, `rate(ledgers_indexed_total{network=…})`
   is non-zero again, and `/status` for the network stops reporting a negative
   `lagLedgers`.

## Which variable is required for which network

An indexer loop only starts for a network whose RPC endpoint is configured:
`SOROBAN_RPC_URL_TESTNET` for testnet (a public default exists), and
`SOROBAN_RPC_URL_MAINNET` for mainnet — without the mainnet variable the
mainnet loop is skipped at boot with the "NOT STARTED" message, while reads
keep serving whatever was last indexed. `NETWORKS` lists the loops one process
should run (`testnet,mainnet`); `STELLAR_NETWORK` names the network reads
default to when a request does not select one.
