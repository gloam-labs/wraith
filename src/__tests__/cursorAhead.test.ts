import request from "supertest";
import { createApp, clearRpcHealthCache } from "../api";
import { isCursorAhead, CURSOR_AHEAD_MARGIN_LEDGERS } from "../indexer";
import { indexerCursorAheadLedgers } from "../metrics";

jest.mock("../db", () => ({
  getLastIndexedLedger: jest.fn(),
  getLastIndexedState: jest.fn(),
  queryTransfers: jest.fn(),
  queryAllTransfers: jest.fn(),
  queryByTxHash: jest.fn(),
  querySummary: jest.fn(),
  prisma: {
    $queryRaw: jest.fn(),
    webhookSubscription: { findMany: jest.fn(), findUnique: jest.fn() },
  },
}));

jest.mock("../api/feeLedger", () => ({
  recordFeeQuotes: jest.fn(),
  feeReport: jest.fn(),
}));

jest.mock("../rpc", () => ({
  getLatestLedger: jest.fn(),
}));

jest.mock("../indexer", () => {
  const actual = jest.requireActual("../indexer");
  return {
    ...actual,
    getAllIndexerStats: jest.fn().mockReturnValue({}),
    runningNetworks: jest.fn().mockReturnValue([]),
    getIndexerStats: jest
      .fn()
      .mockReturnValue({ startedAt: "2024-01-01T00:00:00.000Z", uptimeSeconds: 100, totalIndexed: 50 }),
    isIndexerRunning: jest.fn().mockReturnValue(true),
    isIndexerStopped: jest.fn().mockReturnValue(false),
    getIndexerUnstartedReason: jest.fn().mockReturnValue(undefined),
  };
});

import { getLastIndexedLedger, prisma } from "../db";
import { getLatestLedger } from "../rpc";

const mockGetLastIndexedLedger = getLastIndexedLedger as jest.MockedFunction<typeof getLastIndexedLedger>;
const mockGetLatestLedger = getLatestLedger as jest.MockedFunction<typeof getLatestLedger>;
const mockQueryRaw = prisma.$queryRaw as jest.MockedFunction<typeof prisma.$queryRaw>;

describe("isCursorAhead (pure function)", () => {
  it("returns false when cursor is equal to or behind the tip", () => {
    expect(isCursorAhead(100, 100)).toBe(false);
    expect(isCursorAhead(90, 100)).toBe(false);
    expect(isCursorAhead(0, 100)).toBe(false);
  });

  it("returns false when cursor is ahead by only a few ledgers within the margin", () => {
    expect(isCursorAhead(102, 100)).toBe(false);
    expect(isCursorAhead(105, 100)).toBe(false);
    expect(isCursorAhead(100 + CURSOR_AHEAD_MARGIN_LEDGERS, 100)).toBe(false);
  });

  it("returns true when cursor is ahead by more than the tolerance margin", () => {
    expect(isCursorAhead(100 + CURSOR_AHEAD_MARGIN_LEDGERS + 1, 100)).toBe(true);
    expect(isCursorAhead(500, 100)).toBe(true);
    expect(isCursorAhead(15_000_000, 500)).toBe(true);
  });

  it("respects a custom margin threshold", () => {
    expect(isCursorAhead(105, 100, 3)).toBe(true);
    expect(isCursorAhead(105, 100, 5)).toBe(false);
    expect(isCursorAhead(105, 100, 10)).toBe(false);
  });
});

describe("indexer_cursor_ahead_ledgers Prometheus gauge", () => {
  it("records distance above tip and returns to zero when caught up", async () => {
    indexerCursorAheadLedgers.labels("testnet").set(5000);
    let val = (await indexerCursorAheadLedgers.get()).values.find(
      (v) => v.labels.network === "testnet"
    )?.value;
    expect(val).toBe(5000);

    // Clears to zero in normal running
    indexerCursorAheadLedgers.labels("testnet").set(0);
    val = (await indexerCursorAheadLedgers.get()).values.find(
      (v) => v.labels.network === "testnet"
    )?.value;
    expect(val).toBe(0);
  });
});

describe("GET /readyz — cursor ahead / negative lag", () => {
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    app = createApp();
    clearRpcHealthCache();
    mockQueryRaw.mockResolvedValue([{ 1: 1 }]);
  });

  it("reports indexerCaughtUp: true when lag is within positive maxLag", async () => {
    mockGetLastIndexedLedger.mockResolvedValue(990);
    mockGetLatestLedger.mockResolvedValue(1000);

    const res = await request(app).get("/readyz?maxLag=50");
    expect(res.status).toBe(200);
    expect(res.body.checks.indexerCaughtUp).toBe(true);
    expect(res.body.checks.db).toBe(true);
    expect(res.body.checks.rpc).toBe(true);
  });

  it("reports indexerCaughtUp: false when cursor is ahead of tip (negative lag)", async () => {
    // Testnet reset scenario: saved cursor is 10_000_000, new tip is 1200
    // lag = latest - lastIndexed = 1200 - 10_000_000 = -9_998_800
    mockGetLastIndexedLedger.mockResolvedValue(10_000_000);
    mockGetLatestLedger.mockResolvedValue(1200);

    const res = await request(app).get("/readyz");
    expect(res.status).toBe(200);
    expect(res.body.checks.indexerCaughtUp).toBe(false);
  });
});
