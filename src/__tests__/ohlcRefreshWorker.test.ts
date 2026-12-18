jest.mock("../db", () => ({ prisma: { $queryRaw: jest.fn() } }));

import { prisma } from "../db";
import { renderMetrics, _resetMetrics } from "../metrics";
import {
  extractSafeError,
  refreshOhlcAggregates,
  runOhlcRefreshIteration,
  startOhlcRefreshWorker,
} from "../workers/ohlc-refresh";

const mockQueryRaw = prisma.$queryRaw as jest.Mock;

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
    _resetMetrics();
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
    const queries = mockQueryRaw.mock.calls.map(([parts]) => parts.join(""));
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

  it("runs the first refresh without waiting a full interval and stops scheduling when disposed", async () => {
    const stop = startOhlcRefreshWorker(5_000);

    expect(mockQueryRaw).not.toHaveBeenCalled();
    // First refresh runs soon after start (via setTimeout 0) without waiting full 5s interval
    await jest.advanceTimersByTimeAsync(0);
    expect(mockQueryRaw).toHaveBeenCalledTimes(3);

    // Advance right before next interval
    await jest.advanceTimersByTimeAsync(4_999);
    expect(mockQueryRaw).toHaveBeenCalledTimes(3);

    // Second refresh runs on interval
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

    // Initial tick starts immediately
    await jest.advanceTimersByTimeAsync(0);
    expect(mockQueryRaw).toHaveBeenCalledTimes(3);

    // Subsequent interval ticks while pending are skipped
    await jest.advanceTimersByTimeAsync(3_000);
    expect(mockQueryRaw).toHaveBeenCalledTimes(3);

    pending.resolve([]);
    await jest.advanceTimersByTimeAsync(1_000);
    expect(mockQueryRaw).toHaveBeenCalledTimes(6);
    stop();
  });

  it("waits for remaining bucket queries after a failure, logs per-bucket failure and success, and retries safely", async () => {
    const pending = pendingQuery();
    mockQueryRaw
      .mockRejectedValueOnce(new Error("postgresql://admin:secret@private-db/wraith"))
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce([{ rows_inserted: 5, rows_updated: 6 }]);
    const stop = startOhlcRefreshWorker(1_000);

    await jest.advanceTimersByTimeAsync(0);
    expect(mockQueryRaw).toHaveBeenCalledTimes(3);
    // While 1h query is pending, no logs have been written yet
    expect(console.error).not.toHaveBeenCalled();
    expect(console.log).not.toHaveBeenCalled();

    // Resolve the pending 1h query
    pending.resolve([{ rows_inserted: 3, rows_updated: 4 }]);
    await jest.advanceTimersByTimeAsync(0);

    // 1m failed: logged as safe error event without leaking secret connection string
    expect(console.error).toHaveBeenCalledTimes(1);
    const errLog = JSON.parse((console.error as jest.Mock).mock.calls[0][0]);
    expect(errLog).toMatchObject({
      level: "error",
      event: "ohlc.refresh.failed",
      bucket: "1m",
      errorClass: "Error",
    });
    expect(JSON.stringify(errLog)).not.toContain("secret");
    expect(JSON.stringify(errLog)).not.toContain("postgresql");

    // 1h and 1d succeeded: row counts preserved and logged as ok
    expect(console.log).toHaveBeenCalledTimes(2);
    const logs = (console.log as jest.Mock).mock.calls.map(([call]) => JSON.parse(call));
    expect(logs[0]).toMatchObject({
      level: "info",
      event: "ohlc.refresh.ok",
      bucket: "1h",
      inserted: 3,
      updated: 4,
    });
    expect(logs[1]).toMatchObject({
      level: "info",
      event: "ohlc.refresh.ok",
      bucket: "1d",
      inserted: 5,
      updated: 6,
    });

    // Next interval succeeds for all 3 buckets
    mockQueryRaw.mockResolvedValue([{ rows_inserted: 1, rows_updated: 0 }]);
    await jest.advanceTimersByTimeAsync(1_000);
    expect(mockQueryRaw).toHaveBeenCalledTimes(6);
    stop();
  });

  it("logs a failed 1-hour refresh as the 1-hour bucket and reports counts for 1m and 1d", async () => {
    mockQueryRaw
      .mockResolvedValueOnce([{ rows_inserted: 10, rows_updated: 20 }])
      .mockRejectedValueOnce(Object.assign(new Error("query timed out"), { code: "P2010" }))
      .mockResolvedValueOnce([{ rows_inserted: 30, rows_updated: 40 }]);

    const stop = startOhlcRefreshWorker(10_000);
    await jest.advanceTimersByTimeAsync(0);

    // Check 1h failure log carries safe errorClass and Prisma code
    expect(console.error).toHaveBeenCalledTimes(1);
    const errLog = JSON.parse((console.error as jest.Mock).mock.calls[0][0]);
    expect(errLog).toMatchObject({
      level: "error",
      event: "ohlc.refresh.failed",
      bucket: "1h",
      errorClass: "Error",
      prismaCode: "P2010",
    });
    expect(errLog).not.toHaveProperty("message");
    expect(errLog).not.toHaveProperty("query");

    // Check 1m and 1d still report their counts
    expect(console.log).toHaveBeenCalledTimes(2);
    const logs = (console.log as jest.Mock).mock.calls.map(([call]) => JSON.parse(call));
    expect(logs[0]).toMatchObject({
      level: "info",
      event: "ohlc.refresh.ok",
      bucket: "1m",
      inserted: 10,
      updated: 20,
    });
    expect(logs[1]).toMatchObject({
      level: "info",
      event: "ohlc.refresh.ok",
      bucket: "1d",
      inserted: 30,
      updated: 40,
    });

    stop();
  });

  it("records ohlc_refresh_total and last-success gauge in renderMetrics() with fixed label values", async () => {
    mockQueryRaw
      .mockResolvedValueOnce([{ rows_inserted: 1, rows_updated: 2 }])
      .mockRejectedValueOnce(new Error("failed 1h"))
      .mockResolvedValueOnce([{ rows_inserted: 5, rows_updated: 6 }]);

    const stop = startOhlcRefreshWorker(10_000);
    await jest.advanceTimersByTimeAsync(0);

    const metricsText = await renderMetrics();
    expect(metricsText).toContain('ohlc_refresh_total{bucket="1m",outcome="ok"} 1');
    expect(metricsText).toContain('ohlc_refresh_total{bucket="1h",outcome="failed"} 1');
    expect(metricsText).toContain('ohlc_refresh_total{bucket="1d",outcome="ok"} 1');
    expect(metricsText).toContain('ohlc_last_success_seconds{bucket="1m"}');
    expect(metricsText).toContain('ohlc_last_success_seconds{bucket="1d"}');
    expect(metricsText).not.toContain('ohlc_last_success_seconds{bucket="1h"}');

    stop();
  });

  it("extracts safe error classes and codes from various error types", () => {
    class CustomDatabaseError extends Error {}
    expect(extractSafeError(new CustomDatabaseError("fail"))).toEqual({ errorClass: "CustomDatabaseError" });
    expect(extractSafeError({ name: "CustomNamedError", code: "P2002" })).toEqual({
      errorClass: "CustomNamedError",
      prismaCode: "P2002",
    });
    expect(extractSafeError("string error")).toEqual({ errorClass: "Error" });
    expect(extractSafeError(null)).toEqual({ errorClass: "Error" });
    expect(extractSafeError(undefined)).toEqual({ errorClass: "Error" });
    expect(extractSafeError(Object.create(null))).toEqual({ errorClass: "Error" });
  });

  it("handles non-OhlcRefreshError in runOhlcRefreshIteration safely", async () => {
    mockQueryRaw.mockImplementationOnce(() => {
      throw new TypeError("unexpected non-refresh failure");
    });
    await runOhlcRefreshIteration();
    expect(console.error).toHaveBeenCalledTimes(3);
    const errLog = JSON.parse((console.error as jest.Mock).mock.calls[0][0]);
    expect(errLog).toMatchObject({
      level: "error",
      event: "ohlc.refresh.failed",
      errorClass: "TypeError",
    });
  });
});
