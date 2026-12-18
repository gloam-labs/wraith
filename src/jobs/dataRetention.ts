/**
 * Data retention cleanup job (#373).
 *
 * Prunes indexed events older than RETENTION_DAYS (default 30) across all
 * enabled networks on a periodic background timer.
 *
 * Distinct from `src/jobs/retention.ts`, which handles partition archival.
 *
 * Key properties:
 *  - Decoupled from indexer poll loops: prunes every enabled network whether or
 *    not its loop has started, and also when SKIP_INDEXER=true (#373).
 *  - Bounded batch deletion: deletes in bounded batches (default 5,000 rows)
 *    with yields/pauses between statements and a per-sweep time budget,
 *    preventing long database lock contention.
 *  - Concurrency guard: two sweeps never overlap.
 *  - Safe fallback: malformed or non-positive RETENTION_DAYS defaults to 30 days
 *    with a single warning; never deletes everything and never deletes nothing quietly.
 *  - Operational telemetry: updates retention_pruned_rows_total and retention_last_success_seconds.
 *  - Fault isolation: failure on one network is logged and never crashes the service or stops others.
 */

import {
  PRUNED_TABLES,
  pruneTableBatch,
  resolveRetentionDays,
  type PrunedTable,
} from "../db";
import { recordRetentionPruned, recordRetentionSuccess } from "../metrics";
import { enabledNetworks, type Network } from "../network";

export const DEFAULT_DATA_RETENTION_INTERVAL_MS = 60 * 60 * 1000; // 1 hour
export const DEFAULT_RETENTION_BATCH_SIZE = 5_000;
export const DEFAULT_RETENTION_TIME_BUDGET_MS = 30_000;
export const DEFAULT_RETENTION_BATCH_PAUSE_MS = 50;

export interface DataRetentionRunOptions {
  networks?: Network[];
  retentionDays?: number;
  batchSize?: number;
  timeBudgetMs?: number;
  pauseMs?: number;
  now?: Date;
}

export interface NetworkPruneResult {
  network: Network;
  deleted: Record<PrunedTable, number>;
  totalDeleted: number;
  durationMs: number;
  timeBudgetExceeded: boolean;
  success: boolean;
  error?: unknown;
}

export interface DataRetentionJobResult {
  networks: Record<string, NetworkPruneResult>;
  totalDeleted: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Run a single data retention prune sweep for one network.
 */
export async function pruneNetworkDataRetention(
  network: Network,
  options?: DataRetentionRunOptions
): Promise<NetworkPruneResult> {
  const startMs = Date.now();
  const days = options?.retentionDays ?? resolveRetentionDays();
  const now = options?.now ?? new Date();
  const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  const batchSize = options?.batchSize ?? DEFAULT_RETENTION_BATCH_SIZE;
  const timeBudgetMs = options?.timeBudgetMs ?? DEFAULT_RETENTION_TIME_BUDGET_MS;
  const pauseMs = options?.pauseMs ?? DEFAULT_RETENTION_BATCH_PAUSE_MS;

  const deleted: Record<PrunedTable, number> = {
    transfers: 0,
    nftTransfers: 0,
    hostFnLogs: 0,
    lpShareTransfers: 0,
  };

  let timeBudgetExceeded = false;

  for (const table of PRUNED_TABLES) {
    while (Date.now() - startMs < timeBudgetMs) {
      const count = await pruneTableBatch(table, network, cutoff, batchSize);
      deleted[table] += count;
      if (count > 0) {
        recordRetentionPruned(network, table, count);
      }
      if (count < batchSize) {
        // Table has no more rows older than cutoff
        break;
      }
      if (pauseMs > 0 && Date.now() - startMs < timeBudgetMs) {
        await sleep(pauseMs);
      }
    }

    if (Date.now() - startMs >= timeBudgetMs) {
      timeBudgetExceeded = true;
      break;
    }
  }

  const totalDeleted = Object.values(deleted).reduce((sum, n) => sum + n, 0);
  const durationMs = Date.now() - startMs;

  recordRetentionSuccess(network, Math.floor(now.getTime() / 1000));

  if (totalDeleted > 0) {
    const detail = Object.entries(deleted)
      .filter(([, n]) => n > 0)
      .map(([label, n]) => `${label}=${n}`)
      .join(" ");
    console.log(
      `[dataRetention/${network}] Pruned ${totalDeleted} rows older than ${days}d in ${durationMs}ms: ${detail}`
    );
  }

  return {
    network,
    deleted,
    totalDeleted,
    durationMs,
    timeBudgetExceeded,
    success: true,
  };
}

/**
 * Execute data retention pruning across all target networks.
 */
export async function runDataRetentionJob(
  options?: DataRetentionRunOptions
): Promise<DataRetentionJobResult> {
  const networks = options?.networks ?? enabledNetworks();
  const results: Record<string, NetworkPruneResult> = {};
  let totalDeleted = 0;

  for (const net of networks) {
    try {
      const result = await pruneNetworkDataRetention(net, options);
      results[net] = result;
      totalDeleted += result.totalDeleted;
    } catch (err) {
      console.error(`[dataRetention/${net}] Retention prune failed:`, err);
      results[net] = {
        network: net,
        deleted: { transfers: 0, nftTransfers: 0, hostFnLogs: 0, lpShareTransfers: 0 },
        totalDeleted: 0,
        durationMs: 0,
        timeBudgetExceeded: false,
        success: false,
        error: err,
      };
    }
  }

  return { networks: results, totalDeleted };
}

export interface DataRetentionJobHandle {
  stop: () => void;
  timer: NodeJS.Timeout | null;
}

let activeJobRunning = false;

/** Test-only helper to inspect concurrency guard. */
export function _isDataRetentionJobRunning(): boolean {
  return activeJobRunning;
}

/**
 * Start the periodic data retention background job.
 *
 * Timer is unref'd so it does not hold the process open, and returns
 * a handle with a `stop()` method to cancel future ticks.
 */
export function startDataRetentionJob(options?: {
  intervalMs?: number;
  batchSize?: number;
  timeBudgetMs?: number;
  pauseMs?: number;
}): DataRetentionJobHandle {
  const rawInterval =
    process.env.DATA_RETENTION_INTERVAL_MS ?? process.env.RETENTION_INTERVAL_MS;
  const intervalMs =
    options?.intervalMs ??
    (rawInterval ? parseInt(rawInterval, 10) : DEFAULT_DATA_RETENTION_INTERVAL_MS);

  if (Number.isNaN(intervalMs) || intervalMs <= 0) {
    return { stop: () => {}, timer: null };
  }

  let stopped = false;

  const sweep = async () => {
    if (stopped) return;
    if (activeJobRunning) {
      console.warn("[dataRetention] previous sweep still running, skipping this tick");
      return;
    }
    activeJobRunning = true;
    try {
      await runDataRetentionJob(options);
    } catch (err) {
      console.error("[dataRetention] Unexpected error in retention job:", err);
    } finally {
      activeJobRunning = false;
    }
  };

  // Immediate sweep unawaited
  void sweep();

  const timer = setInterval(() => {
    void sweep();
  }, intervalMs);

  timer.unref?.();

  const stop = () => {
    stopped = true;
    clearInterval(timer);
  };

  return { stop, timer };
}
