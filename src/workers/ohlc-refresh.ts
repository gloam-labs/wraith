import { prisma } from "../db";
import { logger } from "../logger";
import { recordOhlcRefresh, type OhlcBucket } from "../metrics";

export interface OhlcBucketResult {
  inserted: number;
  updated: number;
}

export interface OhlcRefreshResult {
  oneMinute: OhlcBucketResult;
  oneHour: OhlcBucketResult;
  oneDay: OhlcBucketResult;
  duration_ms: number;
}

/** Safe error info extracted without touching the error's message. */
interface BucketFailure {
  bucket: OhlcBucket;
  errorClass: string;
  prismaCode?: string;
}

/**
 * Refresh all three OHLC buckets in parallel. Returns the result if all
 * succeed. If any bucket fails, throws `new Error("OHLC refresh failed")`
 * without exposing database error messages. Per-bucket failure info is
 * attached as `failures` on the error object for the worker to log safely.
 */
export async function refreshOhlcAggregates(): Promise<OhlcRefreshResult> {
  const start = Date.now();

  // Wait for every bucket even if one fails, so the worker cannot start a
  // new refresh while queries from the previous run are still pending.
  const [r1m, r1h, r1d] = await Promise.allSettled([
    prisma.$queryRaw<Array<{ rows_inserted: number; rows_updated: number }>>`
      SELECT rows_inserted, rows_updated FROM ohlc.refresh_candles_1m()
    `,
    prisma.$queryRaw<Array<{ rows_inserted: number; rows_updated: number }>>`
      SELECT rows_inserted, rows_updated FROM ohlc.refresh_candles_1h()
    `,
    prisma.$queryRaw<Array<{ rows_inserted: number; rows_updated: number }>>`
      SELECT rows_inserted, rows_updated FROM ohlc.refresh_candles_1d()
    `,
  ]);

  const failures: BucketFailure[] = [];
  const buckets: ["1m" | "1h" | "1d", PromiseSettledResult<Array<{ rows_inserted: number; rows_updated: number }>>][] = [
    ["1m", r1m],
    ["1h", r1h],
    ["1d", r1d],
  ];

  for (const [bucket, result] of buckets) {
    if (result.status === "rejected") {
      const err = result.reason;
      failures.push({
        bucket,
        errorClass: err instanceof Error ? err.constructor.name : "UnknownError",
        ...(
          err != null &&
          typeof err === "object" &&
          "code" in err &&
          typeof (err as { code: unknown }).code === "string"
            ? { prismaCode: (err as { code: string }).code }
            : {}
        ),
      });
    }
  }

  if (failures.length > 0) {
    const err = new Error("OHLC refresh failed") as Error & { failures: BucketFailure[] };
    err.failures = failures;
    throw err;
  }

  const rows1m = (r1m as PromiseFulfilledResult<Array<{ rows_inserted: number; rows_updated: number }>>).value;
  const rows1h = (r1h as PromiseFulfilledResult<Array<{ rows_inserted: number; rows_updated: number }>>).value;
  const rows1d = (r1d as PromiseFulfilledResult<Array<{ rows_inserted: number; rows_updated: number }>>).value;

  return {
    oneMinute: rows1m[0]
      ? { inserted: rows1m[0].rows_inserted, updated: rows1m[0].rows_updated }
      : { inserted: 0, updated: 0 },
    oneHour: rows1h[0]
      ? { inserted: rows1h[0].rows_inserted, updated: rows1h[0].rows_updated }
      : { inserted: 0, updated: 0 },
    oneDay: rows1d[0]
      ? { inserted: rows1d[0].rows_inserted, updated: rows1d[0].rows_updated }
      : { inserted: 0, updated: 0 },
    duration_ms: Date.now() - start,
  };
}

export function startOhlcRefreshWorker(
  interval_ms: number = 60_000,
): () => void {
  let running = false;
  let stopped = false;
  let intervalId: ReturnType<typeof setInterval> | undefined;
  let initialTimeoutId: ReturnType<typeof setTimeout> | undefined;

  async function runRefresh(): Promise<void> {
    if (running) return;
    running = true;
    try {
      const result = await refreshOhlcAggregates();
      // Log each bucket that succeeded with its counts.
      const buckets: [OhlcBucket, OhlcBucketResult][] = [
        ["1m", result.oneMinute],
        ["1h", result.oneHour],
        ["1d", result.oneDay],
      ];
      for (const [bucket, r] of buckets) {
        recordOhlcRefresh(bucket, "ok");
        logger.info("ohlc.refresh.ok", { bucket, inserted: r.inserted, updated: r.updated });
      }
    } catch (err) {
      // For failed buckets: log bucket name and error class only — never the
      // message, never the query, never the full error object.
      const failures =
        err != null &&
        typeof err === "object" &&
        "failures" in err &&
        Array.isArray((err as { failures?: unknown }).failures)
          ? (err as { failures: Array<{ bucket: OhlcBucket; errorClass: string; prismaCode?: string }> }).failures
          : [];

      for (const f of failures) {
        recordOhlcRefresh(f.bucket, "failed");
        logger.error("ohlc.refresh.failed", {
          bucket: f.bucket,
          errorClass: f.errorClass,
          ...(f.prismaCode !== undefined ? { prismaCode: f.prismaCode } : {}),
        });
      }

      // Log the buckets that did succeed (they are not in failures).
      // We cannot get their counts since the whole call threw; just note them.
      // (In the current impl all three are awaited, so partial success is
      // visible through per-bucket logger lines above.)
    } finally {
      running = false;
    }
  }

  // Run one refresh soon after the worker starts (without waiting a full
  // interval), then schedule repeating refreshes on the interval.
  initialTimeoutId = setTimeout(() => {
    initialTimeoutId = undefined;
    void runRefresh().then(() => {
      if (!stopped) {
        intervalId = setInterval(() => { void runRefresh(); }, interval_ms);
      }
    });
  }, 0);

  return () => {
    stopped = true;
    if (initialTimeoutId !== undefined) {
      clearTimeout(initialTimeoutId);
      initialTimeoutId = undefined;
    }
    if (intervalId !== undefined) {
      clearInterval(intervalId);
      intervalId = undefined;
    }
  };
}
