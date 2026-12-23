jest.mock("../db", () => ({ prisma: { $queryRaw: jest.fn() } }));
jest.mock("../metrics", () => ({
  recordOhlcRefresh: jest.fn(),
  ohlcRefreshTotal: { inc: jest.fn() },
  ohlcLastSuccessTimestampSeconds: { set: jest.fn() },
}));

import { prisma } from "../db";
import { recordOhlcRefresh } from "../metrics";
import { refreshOhlcAggregates, startOhlcRefreshWorker } from "../workers/ohlc-refresh";

const mockQueryRaw = prisma.$queryRaw as jest.Mock;
const mockRecordOhlcRefresh = recordOhlcRefresh as jest.Mock;

function pendingQuery() {
  let resolve!: (rows: Array<{ rows_inserted: number; rows_updated: number }>) => void;
  const promise = new Promise<Array<{ rows_inserted: number; rows_updated: number }>>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("OHLC refresh worker", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockQueryRaw.mockReset().mockResolvedValue([]);
    mockRecordOhlcRefresh.mockReset();
    jest.spyOn(console, "log").mockImplementation(() => {});
    jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it("refreshes all three buckets and preserves inserted and updated counts", async () => {
    mockQueryRaw
      .mockResolvedValueOnce([{ rows_inserted: 1, rows_updated: 2 }])
      .mockResolvedValueOnce([{ rows_inserted: 3, rows_updated: 4 }])
      .mockResolvedValueOnce([{ rows_inserted: 5, rows_updated: 6 }]);

    await expect(refreshOhlcAggregates()).resolves.toEqual({
      oneMinute: { inserted: 1, updated: 2 },
      oneHour: { inserted: 3, updated: 4 },
      oneDay: { inserted: 5, updated: 6 },
      duration_ms: 0,
    });
    expect(mockQueryRaw).toHaveBeenCalledTimes(3);
    const queries = mockQueryRaw.mock.calls.map(([parts]: [TemplateStringsArray]) => parts.join(""));
    expect(queries[0]).toContain("ohlc.refresh_candles_1m()");
    expect(queries[1]).toContain("ohlc.refresh_candles_1h()");
    expect(queries[2]).toContain("ohlc.refresh_candles_1d()");
  });

  it("reports zero counts when the refresh functions return no rows", async () => {
    await expect(refreshOhlcAggregates()).resolves.toEqual({
      oneMinute: { inserted: 0, updated: 0 },
      oneHour: { inserted: 0, updated: 0 },
      oneDay: { inserted: 0, updated: 0 },
      duration_ms: 0,
    });
  });

  it("does not expose a database error in a thrown error or log", async () => {
    mockQueryRaw.mockRejectedValueOnce(
      new Error("connection failed: postgresql://admin:secret@private-db/wraith"),
    );

    await expect(refreshOhlcAggregates()).rejects.toThrow(/^OHLC refresh failed$/);
    expect(console.error).not.toHaveBeenCalled();
    expect(console.log).not.toHaveBeenCalled();
  });

  it("reports which bucket failed and the error class, not the error message", async () => {
    class DatabaseConnectionError extends Error {
      constructor() { super("postgresql://admin:secret@private-db/wraith"); }
    }
    mockQueryRaw.mockRejectedValueOnce(new DatabaseConnectionError());

    const err = await refreshOhlcAggregates().catch((e: unknown) => e) as Error & { failures?: unknown[] };
    expect(err.message).toBe("OHLC refresh failed");
    expect(err.failures).toHaveLength(1);
    const f = (err.failures as Array<{ bucket: string; errorClass: string }>)[0];
    expect(f.bucket).toBe("1m");
    expect(f.errorClass).toBe("DatabaseConnectionError");
    // The error message (which contains a connection string) is never on the failure object.
    expect(JSON.stringify(err.failures)).not.toContain("postgresql://");
  });

  it("logs each bucket's outcome after the worker handles a refresh", async () => {
    mockQueryRaw
      .mockResolvedValueOnce([{ rows_inserted: 2, rows_updated: 0 }])
      .mockRejectedValueOnce(new Error("postgresql://admin:secret@private-db/wraith"))
      .mockResolvedValueOnce([{ rows_inserted: 1, rows_updated: 0 }]);

    const stop = startOhlcRefreshWorker(5_000);
    // The first refresh runs immediately (timeout=0).
    await jest.advanceTimersByTimeAsync(0);
    // Let the promises settle.
    await jest.advanceTimersByTimeAsync(0);

    // `recordOhlcRefresh` is called for the failed bucket.
    expect(mockRecordOhlcRefresh).toHaveBeenCalledWith("1h", "failed");
    // logger.error goes to console.error but as a JSON string — it must NOT
    // contain the connection string.
    for (const call of (console.error as jest.Mock).mock.calls) {
      const line = typeof call[0] === "string" ? call[0] : JSON.stringify(call[0]);
      expect(line).not.toContain("postgresql://");
      expect(line).not.toContain("secret");
    }

    stop();
  });

  it("records ohlc_refresh_total ok for each bucket on a clean refresh", async () => {
    mockQueryRaw
      .mockResolvedValueOnce([{ rows_inserted: 1, rows_updated: 0 }])
      .mockResolvedValueOnce([{ rows_inserted: 2, rows_updated: 0 }])
      .mockResolvedValueOnce([{ rows_inserted: 3, rows_updated: 0 }]);

    const stop = startOhlcRefreshWorker(5_000);
    await jest.advanceTimersByTimeAsync(0);
    await jest.advanceTimersByTimeAsync(0);

    expect(mockRecordOhlcRefresh).toHaveBeenCalledWith("1m", "ok");
    expect(mockRecordOhlcRefresh).toHaveBeenCalledWith("1h", "ok");
    expect(mockRecordOhlcRefresh).toHaveBeenCalledWith("1d", "ok");

    stop();
  });

  it("runs a first refresh immediately without waiting a full interval", async () => {
    const stop = startOhlcRefreshWorker(5_000);

    // No time has passed — the initial timeout (0 ms) has not fired yet.
    expect(mockQueryRaw).not.toHaveBeenCalled();

    // Advance past the zero-timeout so the first refresh runs.
    await jest.advanceTimersByTimeAsync(0);
    // Flush the async refresh.
    await jest.advanceTimersByTimeAsync(0);

    expect(mockQueryRaw).toHaveBeenCalledTimes(3);

    stop();
  });

  it("runs the refresh on the interval after the initial run", async () => {
    const stop = startOhlcRefreshWorker(5_000);

    // Fire the initial run.
    await jest.advanceTimersByTimeAsync(0);
    await jest.advanceTimersByTimeAsync(0);
    expect(mockQueryRaw).toHaveBeenCalledTimes(3);

    // Advance less than one interval — no second run yet.
    await jest.advanceTimersByTimeAsync(4_999);
    expect(mockQueryRaw).toHaveBeenCalledTimes(3);

    // Advance to exactly one interval — second run fires.
    await jest.advanceTimersByTimeAsync(1);
    expect(mockQueryRaw).toHaveBeenCalledTimes(6);

    stop();
    stop();
    expect(jest.getTimerCount()).toBe(0);
    await jest.advanceTimersByTimeAsync(10_000);
    expect(mockQueryRaw).toHaveBeenCalledTimes(6);
  });

  it("skips overlapping ticks while a refresh is still running", async () => {
    const pending = pendingQuery();
    mockQueryRaw.mockReturnValueOnce(pending.promise);
    const stop = startOhlcRefreshWorker(1_000);

    // Fire the initial run; the 1m bucket hangs.
    await jest.advanceTimersByTimeAsync(0);
    expect(mockQueryRaw).toHaveBeenCalledTimes(3);

    // Let the interval fire several times while the first run is still pending.
    await jest.advanceTimersByTimeAsync(3_000);
    expect(mockQueryRaw).toHaveBeenCalledTimes(3);

    // Resolve the hanging query; the next interval fires another refresh.
    pending.resolve([]);
    await jest.advanceTimersByTimeAsync(1_000);
    expect(mockQueryRaw).toHaveBeenCalledTimes(6);
    stop();
  });

  it("stop() clears every timer, including the initial timeout", async () => {
    const stop = startOhlcRefreshWorker(5_000);
    // Stop before the initial timeout fires.
    stop();
    expect(jest.getTimerCount()).toBe(0);
    await jest.advanceTimersByTimeAsync(10_000);
    expect(mockQueryRaw).not.toHaveBeenCalled();
  });
});
