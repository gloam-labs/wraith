import request from "supertest";
import { createApp } from "../api";
import {
  isCursorAhead,
  checkCursorAhead,
  CURSOR_AHEAD_MARGIN_LEDGERS,
  CURSOR_AHEAD_LOG_THROTTLE_MS,
  _createLoopForTesting,
  _resetIndexerLoops,
} from "../indexer";
import { indexerCursorAheadLedgers, renderMetrics } from "../metrics";
import { logger } from "../logger";

jest.mock("../db", () => ({
  getLastIndexedLedger: jest.fn(),
  getLastIndexedState: jest.fn(),
  setLastIndexedLedger: jest.fn(),
  rollbackToLedger: jest.fn(),
  pruneOldTransfers: jest.fn(),
  queryTransfers: jest.fn(),
  queryAllTransfers: jest.fn(),
  queryByTxHash: jest.fn(),
  querySummary: jest.fn(),
  prisma: {
    $queryRaw: jest.fn(),
    webhookSubscription: { findMany: jest.fn(), findUnique: jest.fn() },
  },
}));

jest.mock("../rpc", () => ({
  getLatestLedger: jest.fn(),
  validateNetworkConfig: jest.fn(),
  withRetry: jest.fn((fn: () => unknown) => fn()),
  _resetRpcClients: jest.fn(),
}));

import { getLastIndexedLedger, prisma, setLastIndexedLedger, rollbackToLedger } from "../db";
import { getLatestLedger } from "../rpc";

const mockGetLastIndexedLedger = getLastIndexedLedger as jest.MockedFunction<typeof getLastIndexedLedger>;
const mockGetLatestLedger = getLatestLedger as jest.MockedFunction<typeof getLatestLedger>;
const mockQueryRaw = prisma.$queryRaw as jest.MockedFunction<typeof prisma.$queryRaw>;
const mockSetLastIndexedLedger = setLastIndexedLedger as jest.MockedFunction<typeof setLastIndexedLedger>;
const mockRollbackToLedger = rollbackToLedger as jest.MockedFunction<typeof rollbackToLedger>;

describe("Issue #451: Testnet reset cursor-ahead detection and alerting", () => {
  const app = createApp();

  beforeEach(() => {
    jest.clearAllMocks();
    _resetIndexerLoops();
    mockQueryRaw.mockResolvedValue([{ "?column?": 1 }]);
  });

  describe("Pure function isCursorAhead", () => {
    it("returns false when cursor is equal to or behind the tip", () => {
      expect(isCursorAhead(100, 100)).toBe(false);
      expect(isCursorAhead(90, 100)).toBe(false);
      expect(isCursorAhead(0, 100)).toBe(false);
    });

    it("returns false when cursor is ahead within the normal margin", () => {
      // Small drift (<= 10 ledgers by default) is normal
      expect(isCursorAhead(105, 100, CURSOR_AHEAD_MARGIN_LEDGERS)).toBe(false);
      expect(isCursorAhead(110, 100, CURSOR_AHEAD_MARGIN_LEDGERS)).toBe(false);
    });

    it("returns true when cursor is ahead by more than the margin", () => {
      expect(isCursorAhead(111, 100, CURSOR_AHEAD_MARGIN_LEDGERS)).toBe(true);
      expect(isCursorAhead(150, 100, CURSOR_AHEAD_MARGIN_LEDGERS)).toBe(true);
    });

    it("returns true when cursor is millions of ledgers ahead after a testnet wipe", () => {
      const savedCursor = 5_200_000;
      const newChainTip = 120;
      expect(isCursorAhead(savedCursor, newChainTip)).toBe(true);
    });
  });

  describe("Gauge and Throttled Logger (checkCursorAhead)", () => {
    let errorSpy: jest.SpyInstance;

    beforeEach(() => {
      errorSpy = jest.spyOn(logger, "error").mockImplementation(() => ({} as any));
    });

    afterEach(() => {
      errorSpy.mockRestore();
    });

    it("sets the gauge and logs an error when cursor is ahead", async () => {
      const loop = _createLoopForTesting("testnet");
      const cursor = 5_000_000;
      const tip = 100;
      const aheadBy = cursor - tip;

      const isAhead = checkCursorAhead("testnet", cursor, tip, loop);
      expect(isAhead).toBe(true);

      const metrics = await renderMetrics();
      expect(metrics).toContain(`indexer_cursor_ahead_ledgers{network="testnet"} ${aheadBy}`);

      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledWith("indexer.cursor_ahead", expect.objectContaining({
        network: "testnet",
        cursor,
        tip,
        aheadBy,
      }));
    });

    it("throttles error logs so it does not log on every pass", () => {
      const loop = _createLoopForTesting("testnet");
      const cursor = 5_000_000;
      const tip = 100;

      // Pass 1: logs
      checkCursorAhead("testnet", cursor, tip, loop);
      expect(errorSpy).toHaveBeenCalledTimes(1);

      // Pass 2 immediately after: throttled, does not log again
      checkCursorAhead("testnet", cursor, tip, loop);
      expect(errorSpy).toHaveBeenCalledTimes(1);

      // Pass 3 just before throttle window ends: still throttled
      loop.lastCursorAheadLogTime = Date.now() - (CURSOR_AHEAD_LOG_THROTTLE_MS - 1000);
      checkCursorAhead("testnet", cursor, tip, loop);
      expect(errorSpy).toHaveBeenCalledTimes(1);

      // Pass 4 after throttle window expires: logs again
      loop.lastCursorAheadLogTime = Date.now() - (CURSOR_AHEAD_LOG_THROTTLE_MS + 1000);
      checkCursorAhead("testnet", cursor, tip, loop);
      expect(errorSpy).toHaveBeenCalledTimes(2);
    });

    it("clears the gauge back to zero when state resolves", async () => {
      const loop = _createLoopForTesting("testnet");

      // First set ahead state
      checkCursorAhead("testnet", 5_000_000, 100, loop);
      let metrics = await renderMetrics();
      expect(metrics).toContain('indexer_cursor_ahead_ledgers{network="testnet"} 4999900');

      // State clears (cursor is caught up with tip)
      const isAhead = checkCursorAhead("testnet", 100, 100, loop);
      expect(isAhead).toBe(false);

      metrics = await renderMetrics();
      expect(metrics).toContain('indexer_cursor_ahead_ledgers{network="testnet"} 0');
    });
  });

  describe("Health & Readiness Probe (/readyz)", () => {
    it("reports network as NOT caught up and status as degraded when lag is negative", async () => {
      // DB has pre-reset cursor (5,000,000), RPC returns new chain tip (100) -> lag is -4,999,900
      mockGetLastIndexedLedger.mockResolvedValue(5_000_000);
      mockGetLatestLedger.mockResolvedValue(100);

      const res = await request(app).get("/readyz");

      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.status).toBe("degraded");
      expect(res.body.stale).toBe(true);
      expect(res.body.checks).toEqual({
        db: true,
        rpc: true,
        indexerCaughtUp: false,
      });
      expect(res.headers["x-data-stale"]).toBe("true");
    });

    it("reports network as caught up and status as healthy when lag is positive and within maxLag", async () => {
      mockGetLastIndexedLedger.mockResolvedValue(95);
      mockGetLatestLedger.mockResolvedValue(100);

      const res = await request(app).get("/readyz");

      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.status).toBe("healthy");
      expect(res.body.checks).toEqual({
        db: true,
        rpc: true,
        indexerCaughtUp: true,
      });
      expect(res.body.stale).toBeUndefined();
    });
  });

  describe("Safety Invariant", () => {
    it("never automatically rolls back or sets cursor backwards", () => {
      const loop = _createLoopForTesting("testnet");
      checkCursorAhead("testnet", 5_000_000, 100, loop);

      expect(mockSetLastIndexedLedger).not.toHaveBeenCalled();
      expect(mockRollbackToLedger).not.toHaveBeenCalled();
    });
  });
});
