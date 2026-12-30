import { prisma } from "../db";
import { logger } from "../logger";
import { recordOhlcRefresh, setOhlcLastSuccess, type OhlcBucket } from "../metrics";

export type OhlcBucketOutcome =
  | { ok: true; inserted: number; updated: number }
  | { ok: false; errorClass: string; prismaCode?: string };

export interface OhlcRefreshResult {
  oneMinute: { inserted: number; updated: number };
  oneHour: { inserted: number; updated: number };
  oneDay: { inserted: number; updated: number };
  duration_ms: number;
}

export function extractSafeError(err: unknown): { errorClass: string; prismaCode?: string } {
  const errorClass =
    err && typeof err === "object" && err.constructor && typeof err.constructor.name === "string" && err.constructor.name !== "Object"
      ? err.constructor.name
      : err && typeof err === "object" && "name" in err && typeof (err as { name: unknown }).name === "string"
        ? (err as { name: string }).name
        : "Error";

  const prismaCode =
    err && typeof err === "object" && "code" in err && typeof (err as { code: unknown }).code === "string"
      ? (err as { code: string }).code
      : undefined;

  return {
    errorClass,
    ...(prismaCode ? { prismaCode } : {}),
  };
}

export class OhlcRefreshError extends Error {
  readonly oneMinute: OhlcBucketOutcome;
  readonly oneHour: OhlcBucketOutcome;
  readonly oneDay: OhlcBucketOutcome;
  readonly duration_ms: number;

  constructor(
    oneMinute: OhlcBucketOutcome,
    oneHour: OhlcBucketOutcome,
    oneDay: OhlcBucketOutcome,
    duration_ms: number,
  ) {
    super("OHLC refresh failed");
    this.name = "OhlcRefreshError";
    this.oneMinute = oneMinute;
    this.oneHour = oneHour;
    this.oneDay = oneDay;
    this.duration_ms = duration_ms;
  }
}

export async function refreshOhlcAggregates(): Promise<OhlcRefreshResult> {
  const start = Date.now();

  // Wait for every bucket even if one fails, so the worker cannot start a
  // new refresh while queries from the previous run are still pending.
  const results = await Promise.allSettled([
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

  const duration = Date.now() - start;

  const parseBucket = (
    result: PromiseSettledResult<Array<{ rows_inserted: number; rows_updated: number }>>,
  ): OhlcBucketOutcome => {
    if (result.status === "rejected") {
      return { ok: false, ...extractSafeError(result.reason) };
    }
    const row = result.value[0];
    return {
      ok: true,
      inserted: row?.rows_inserted ?? 0,
      updated: row?.rows_updated ?? 0,
    };
  };

  const m1 = parseBucket(results[0]!);
  const h1 = parseBucket(results[1]!);
  const d1 = parseBucket(results[2]!);

  if (!m1.ok || !h1.ok || !d1.ok) {
    throw new OhlcRefreshError(m1, h1, d1, duration);
  }

  return {
    oneMinute: { inserted: m1.inserted, updated: m1.updated },
    oneHour: { inserted: h1.inserted, updated: h1.updated },
    oneDay: { inserted: d1.inserted, updated: d1.updated },
    duration_ms: duration,
  };
}

function reportBucketOutcome(bucket: OhlcBucket, outcome: OhlcBucketOutcome): void {
  if (outcome.ok) {
    recordOhlcRefresh(bucket, "ok");
    setOhlcLastSuccess(bucket);
    logger.info("ohlc.refresh.ok", {
      bucket,
      inserted: outcome.inserted,
      updated: outcome.updated,
    });
  } else {
    recordOhlcRefresh(bucket, "failed");
    logger.error("ohlc.refresh.failed", {
      bucket,
      errorClass: outcome.errorClass,
      ...(outcome.prismaCode ? { prismaCode: outcome.prismaCode } : {}),
    });
  }
}

export async function runOhlcRefreshIteration(): Promise<void> {
  const start = Date.now();
  let m1: OhlcBucketOutcome;
  let h1: OhlcBucketOutcome;
  let d1: OhlcBucketOutcome;

  try {
    const res = await refreshOhlcAggregates();
    m1 = { ok: true, ...res.oneMinute };
    h1 = { ok: true, ...res.oneHour };
    d1 = { ok: true, ...res.oneDay };
  } catch (err) {
    if (err instanceof OhlcRefreshError) {
      m1 = err.oneMinute;
      h1 = err.oneHour;
      d1 = err.oneDay;
    } else {
      const safe = extractSafeError(err);
      m1 = { ok: false, ...safe };
      h1 = { ok: false, ...safe };
      d1 = { ok: false, ...safe };
    }
  }

  reportBucketOutcome("1m", m1);
  reportBucketOutcome("1h", h1);
  reportBucketOutcome("1d", d1);
}

export function startOhlcRefreshWorker(
  interval_ms: number = 60_000,
): () => void {
  let running = false;
  let initialTimer: NodeJS.Timeout | null = null;
  let intervalTimer: NodeJS.Timeout | null = null;

  const runTick = async () => {
    if (running) return;
    running = true;
    try {
      await runOhlcRefreshIteration();
    } catch {
      // Safe fallback: worker must never crash
    } finally {
      running = false;
    }
  };

  // Run one refresh soon after start without waiting for the full interval.
  initialTimer = setTimeout(() => {
    initialTimer = null;
    void runTick();
  }, 0);

  intervalTimer = setInterval(() => {
    void runTick();
  }, interval_ms);

  return () => {
    if (initialTimer !== null) {
      clearTimeout(initialTimer);
      initialTimer = null;
    }
    if (intervalTimer !== null) {
      clearInterval(intervalTimer);
      intervalTimer = null;
    }
  };
}
