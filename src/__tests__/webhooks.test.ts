/**
 * Tests for the webhook delivery system.
 *
 * Covers:
 *   - HMAC signature generation and verification
 *   - Filter evaluation (contract, from, to, min_amount)
 *   - REST endpoints (POST/GET/DELETE /webhooks, GET /webhooks/:id/deliveries)
 *     with the DB layer mocked
 */

import crypto from "crypto";
import supertest from "supertest";
import { createApp } from "../api";
import {
  signPayload,
  matchesFilter,
  sweepDueDeliveries,
  pruneOldDeliveries,
  startWebhookWorker,
  GRACE_PERIOD_MS,
  RETENTION_DAYS,
  MAX_CONCURRENT_DELIVERIES,
  CLAIM_LEASE_MS,
} from "../workers/webhooks";
import { transferEmitter } from "../events";
import type { TransferEvent } from "../events";

// ─── Mock DB + dependencies ───────────────────────────────────────────────────
jest.mock("../db", () => ({
  prisma: {
    webhookSubscription: {
      create:   jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn(),
      delete:   jest.fn(),
    },
    webhookDelivery: {
      findMany: jest.fn().mockResolvedValue([]),
      count:    jest.fn().mockResolvedValue(0),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      findUnique: jest.fn().mockResolvedValue(null),
      update:     jest.fn().mockResolvedValue({}),
      create:     jest.fn().mockResolvedValue({ id: 1 }),
    },
    $transaction: jest.fn(async (ops: Promise<unknown>[]) => Promise.all(ops)),
    $queryRaw: jest.fn().mockResolvedValue([{ "?column?": 1 }]),
    tokenTransfer: {
      count:    jest.fn().mockResolvedValue(0),
      findMany: jest.fn().mockResolvedValue([]),
    },
    indexerState: { findUnique: jest.fn().mockResolvedValue(null) },
  },
  getLastIndexedLedger: jest.fn().mockResolvedValue(1000),
  queryTransfers:    jest.fn().mockResolvedValue({ total: 0, transfers: [] }),
  queryAllTransfers: jest.fn().mockResolvedValue({ total: 0, transfers: [] }),
  queryByTxHash:     jest.fn().mockResolvedValue([]),
  querySummary:      jest.fn().mockResolvedValue([]),
}));

jest.mock("../rpc", () => ({
  getLatestLedger:      jest.fn().mockResolvedValue(1002),
  validateNetworkConfig: jest.fn(),
}));

jest.mock("../indexer", () => ({
  // #161: /status also reads per-network loop state. Listed explicitly
  // because a partial mock silently 500s the route rather than failing loudly.
  getAllIndexerStats: jest.fn().mockReturnValue({}),
  runningNetworks: jest.fn().mockReturnValue([]),
  getIndexerStats: jest.fn().mockReturnValue({
    startedAt: "2024-01-01T00:00:00Z",
    uptimeSeconds: 0,
    totalIndexed: 0,
  }),
}));



const { prisma } = require("../db");

// ─── Helpers ─────────────────────────────────────────────────────────────────
const makeTransfer = (overrides: Partial<TransferEvent> = {}): TransferEvent => ({
  contractId:     "CBC42KFZO33TYVFDOUXFRWXYYXHFGH7W5GM4IJQSXKGFINKL2XPP4XTE",
  eventType:      "transfer",
  fromAddress:    "GDWCO35QUYQLGO6P7OLW4BZWNMMGGUWNPLRVPLCBVG7YNVDZKUDIW4KN",
  toAddress:      "GCXOO7OIJZ2HEOZODLOEISNVO6CBPK4PISRJCZYRFT37H7XGHDLB3C7O",
  amount:         "1000000000",
  ledger:         100,
  ledgerClosedAt: new Date("2024-01-01T00:00:00Z"),
  txHash:         "abc123",
  eventId:        "0001-0001",
  network:        "testnet",
  ...overrides,
});

// ─── signPayload ──────────────────────────────────────────────────────────────
describe("signPayload", () => {
  it("produces a sha256= prefixed hex string", () => {
    const sig = signPayload("mysecret", '{"hello":"world"}');
    expect(sig).toMatch(/^sha256=[0-9a-f]{64}$/);
  });

  it("is verifiable with Node crypto", () => {
    const secret = "supersecret";
    const body   = '{"test":true}';
    const sig    = signPayload(secret, body);
    const expected = "sha256=" + crypto.createHmac("sha256", secret).update(body).digest("hex");
    expect(sig).toBe(expected);
  });

  it("different secrets produce different signatures", () => {
    const body = '{"x":1}';
    expect(signPayload("secret-a", body)).not.toBe(signPayload("secret-b", body));
  });
});

// ─── matchesFilter ────────────────────────────────────────────────────────────
describe("matchesFilter", () => {
  const t = makeTransfer();

  it("null filter matches everything", () => {
    expect(matchesFilter(t, null)).toBe(true);
  });

  it("empty filter object matches everything", () => {
    expect(matchesFilter(t, {})).toBe(true);
  });

  it("contract filter: match", () => {
    expect(matchesFilter(t, { contract: t.contractId })).toBe(true);
  });

  it("contract filter: no match", () => {
    expect(matchesFilter(t, { contract: "CDIFFERENT" })).toBe(false);
  });

  it("from filter: match", () => {
    expect(matchesFilter(t, { from: t.fromAddress! })).toBe(true);
  });

  it("from filter: no match", () => {
    expect(matchesFilter(t, { from: "GDIFFERENT" })).toBe(false);
  });

  it("to filter: match", () => {
    expect(matchesFilter(t, { to: t.toAddress! })).toBe(true);
  });

  it("min_amount: passes when amount >= min", () => {
    expect(matchesFilter(t, { min_amount: "500000000" })).toBe(true);
  });

  it("min_amount: blocked when amount < min", () => {
    expect(matchesFilter(t, { min_amount: "2000000000" })).toBe(false);
  });

  it("combined filter: all conditions must match", () => {
    expect(matchesFilter(t, { contract: t.contractId, from: t.fromAddress! })).toBe(true);
    expect(matchesFilter(t, { contract: t.contractId, from: "GDIFF" })).toBe(false);
  });
});

// ─── REST endpoints ───────────────────────────────────────────────────────────
describe("POST /webhooks", () => {
  const app = createApp();

  beforeEach(() => jest.clearAllMocks());

  it("creates a subscription and returns 201", async () => {
    prisma.webhookSubscription.create.mockResolvedValueOnce({
      id: 1, url: "https://example.com/hook", filter: null, active: true,
      createdAt: new Date(),
    });

    const res = await supertest(app).post("/webhooks").send({
      url:    "https://example.com/hook",
      secret: "s3cr3t",
    });

    expect(res.status).toBe(201);
    expect(res.body.id).toBe(1);
    expect(res.body).not.toHaveProperty("secret"); // secret must not leak
  });

  it("returns 400 when url is missing", async () => {
    const res = await supertest(app).post("/webhooks").send({ secret: "x" });
    expect(res.status).toBe(400);
  });

  it("returns 400 when secret is missing", async () => {
    const res = await supertest(app).post("/webhooks").send({ url: "https://x.com" });
    expect(res.status).toBe(400);
  });

  it("returns 400 for unknown filter keys", async () => {
    const res = await supertest(app).post("/webhooks").send({
      url: "https://x.com", secret: "s", filter: { unknown_key: "x" },
    });
    expect(res.status).toBe(400);
  });
});

describe("GET /webhooks", () => {
  const app = createApp();

  it("returns subscription list without secrets", async () => {
    prisma.webhookSubscription.findMany.mockResolvedValueOnce([
      { id: 1, url: "https://a.com", filter: null, active: true, createdAt: new Date(), updatedAt: new Date() },
    ]);

    const res = await supertest(app).get("/webhooks");
    expect(res.status).toBe(200);
    expect(res.body.subscriptions).toHaveLength(1);
    expect(res.body.subscriptions[0]).not.toHaveProperty("secret");
  });
});

describe("DELETE /webhooks/:id", () => {
  const app = createApp();

  it("deletes an existing subscription", async () => {
    prisma.webhookSubscription.findUnique.mockResolvedValueOnce({ id: 1 });
    prisma.webhookSubscription.delete.mockResolvedValueOnce({ id: 1 });

    const res = await supertest(app).delete("/webhooks/1");
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
  });

  it("returns 404 when subscription does not exist", async () => {
    prisma.webhookSubscription.findUnique.mockResolvedValueOnce(null);

    const res = await supertest(app).delete("/webhooks/999");
    expect(res.status).toBe(404);
  });
});

describe("GET /webhooks/:id/deliveries", () => {
  const app = createApp();

  it("returns paginated delivery log", async () => {
    prisma.webhookSubscription.findUnique.mockResolvedValueOnce({ id: 1 });
    prisma.$transaction.mockResolvedValueOnce([2, [
      { id: 1, eventId: "evt-1", status: "success", attempts: 1, lastStatusCode: 200, lastError: null, nextRetryAt: null, deliveredAt: new Date(), createdAt: new Date() },
      { id: 2, eventId: "evt-2", status: "failed",  attempts: 5, lastStatusCode: 503, lastError: "timeout", nextRetryAt: null, deliveredAt: null, createdAt: new Date() },
    ]]);

    const res = await supertest(app).get("/webhooks/1/deliveries");
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(2);
    expect(res.body.deliveries).toHaveLength(2);
  });

  it("returns 404 for unknown subscription", async () => {
    prisma.webhookSubscription.findUnique.mockResolvedValueOnce(null);

    const res = await supertest(app).get("/webhooks/999/deliveries");
    expect(res.status).toBe(404);
  });
});

// ─── Webhook worker & retry loop tests (#379) ─────────────────────────────────
describe("webhook worker retry loop and persistence (#379)", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = jest.fn().mockResolvedValue({
      status: 200,
      ok: true,
    } as Response);
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  it("queries stranded deliveries with attempts=0 older than grace period and retries with attempts>0", async () => {
    prisma.webhookDelivery.findMany.mockResolvedValueOnce([]);

    await sweepDueDeliveries();

    expect(prisma.webhookDelivery.findMany).toHaveBeenCalledWith({
      where: {
        status: "pending",
        nextRetryAt: { lte: expect.any(Date) },
        OR: [
          { attempts: { gt: 0 } },
          { attempts: 0, createdAt: { lte: expect.any(Date) } },
        ],
      },
      take: 50,
      orderBy: { nextRetryAt: "asc" },
    });

    // Validate that the grace period cutoff is approximately now - GRACE_PERIOD_MS
    const callArgs = prisma.webhookDelivery.findMany.mock.calls[0][0];
    const cutoff = callArgs.where.OR[1].attempts === 0 ? callArgs.where.OR[1].createdAt.lte : null;
    expect(cutoff).toBeInstanceOf(Date);
    const diffMs = Date.now() - cutoff.getTime();
    expect(diffMs).toBeGreaterThanOrEqual(GRACE_PERIOD_MS - 5000);
    expect(diffMs).toBeLessThanOrEqual(GRACE_PERIOD_MS + 5000);
  });

  it("delivers a stranded delivery (attempts=0, createdAt > 60s ago)", async () => {
    const strandedDate = new Date(Date.now() - 120_000);
    const strandedDelivery = {
      id: 42,
      subscriptionId: 1,
      payload: { test: "data" },
      status: "pending",
      attempts: 0,
      nextRetryAt: strandedDate,
      createdAt: strandedDate,
      subscription: {
        id: 1,
        active: true,
        url: "https://example.com/webhook",
        secret: "s3cr3t",
      },
    };

    prisma.webhookDelivery.findMany.mockResolvedValueOnce([strandedDelivery]);
    prisma.webhookDelivery.updateMany.mockResolvedValueOnce({ count: 1 });
    prisma.webhookDelivery.findUnique.mockResolvedValueOnce(strandedDelivery);
    prisma.webhookDelivery.update.mockResolvedValueOnce({ ...strandedDelivery, status: "success", attempts: 1 });

    const count = await sweepDueDeliveries();

    expect(count).toBe(1);
    expect(prisma.webhookDelivery.updateMany).toHaveBeenCalledWith({
      where: {
        id: 42,
        status: "pending",
        nextRetryAt: strandedDate,
      },
      data: {
        nextRetryAt: expect.any(Date),
      },
    });
    expect(global.fetch).toHaveBeenCalledWith(
      "https://example.com/webhook",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          "Content-Type": "application/json",
          "X-Wraith-Delivery": "42",
        }),
      })
    );
  });

  it("prevents double-dispatch across concurrent sweeps via optimistic claim", async () => {
    const delivery = {
      id: 101,
      subscriptionId: 1,
      payload: { event: "transfer" },
      status: "pending",
      attempts: 1,
      nextRetryAt: new Date(Date.now() - 1000),
      createdAt: new Date(Date.now() - 120_000),
      subscription: {
        id: 1,
        active: true,
        url: "https://example.com/webhook",
        secret: "s3cr3t",
      },
    };

    // Both sweeps discover the same pending delivery
    prisma.webhookDelivery.findMany.mockResolvedValue([delivery]);

    // Sweep 1 successfully claims the row; Sweep 2 fails because nextRetryAt changed
    prisma.webhookDelivery.updateMany
      .mockResolvedValueOnce({ count: 1 }) // sweep 1 claims
      .mockResolvedValueOnce({ count: 0 }); // sweep 2 rejected

    prisma.webhookDelivery.findUnique.mockResolvedValue(delivery);
    prisma.webhookDelivery.update.mockResolvedValue({ ...delivery, status: "success", attempts: 2 });

    const [sweep1Result, sweep2Result] = await Promise.all([
      sweepDueDeliveries(),
      sweepDueDeliveries(),
    ]);

    expect(sweep1Result).toBe(1);
    expect(sweep2Result).toBe(0);
    // fetch should only have been called once for this delivery
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("limits sweep dispatch concurrency to MAX_CONCURRENT_DELIVERIES", async () => {
    const items = Array.from({ length: 12 }, (_, i) => ({
      id: i + 1,
      subscriptionId: 1,
      payload: { id: i + 1 },
      status: "pending",
      attempts: 1,
      nextRetryAt: new Date(Date.now() - 5000),
      createdAt: new Date(Date.now() - 120_000),
      subscription: {
        id: 1,
        active: true,
        url: `https://example.com/webhook/${i + 1}`,
        secret: "sec",
      },
    }));

    prisma.webhookDelivery.findMany.mockResolvedValueOnce(items);
    prisma.webhookDelivery.updateMany.mockResolvedValue({ count: 1 });
    items.forEach((item) => {
      prisma.webhookDelivery.findUnique.mockResolvedValueOnce(item);
    });

    let currentConcurrency = 0;
    let maxObservedConcurrency = 0;

    (global.fetch as jest.Mock).mockImplementation(async () => {
      currentConcurrency++;
      if (currentConcurrency > maxObservedConcurrency) {
        maxObservedConcurrency = currentConcurrency;
      }
      // simulate network delay
      await new Promise((r) => setTimeout(r, 20));
      currentConcurrency--;
      return { status: 200, ok: true };
    });

    const count = await sweepDueDeliveries();

    expect(count).toBe(12);
    expect(maxObservedConcurrency).toBeLessThanOrEqual(MAX_CONCURRENT_DELIVERIES);
    expect(maxObservedConcurrency).toBeGreaterThan(0);
  });
});

describe("pruneOldDeliveries (#379)", () => {
  beforeEach(() => jest.clearAllMocks());

  it("deletes finished (success and failed) deliveries older than RETENTION_DAYS", async () => {
    prisma.webhookDelivery.deleteMany.mockResolvedValueOnce({ count: 15 });

    const deleted = await pruneOldDeliveries(7);

    expect(deleted).toBe(15);
    expect(prisma.webhookDelivery.deleteMany).toHaveBeenCalledWith({
      where: {
        status: { in: ["success", "failed"] },
        createdAt: { lte: expect.any(Date) },
      },
    });

    // Cutoff date must be ~7 days ago
    const callArgs = prisma.webhookDelivery.deleteMany.mock.calls[0][0];
    const cutoff = callArgs.where.createdAt.lte;
    const daysDiff = (Date.now() - cutoff.getTime()) / (1000 * 60 * 60 * 24);
    expect(daysDiff).toBeCloseTo(7, 0);
  });

  it("never deletes pending deliveries during pruning", async () => {
    prisma.webhookDelivery.deleteMany.mockResolvedValueOnce({ count: 0 });

    await pruneOldDeliveries(RETENTION_DAYS);

    const callArgs = prisma.webhookDelivery.deleteMany.mock.calls[0][0];
    expect(callArgs.where.status).toEqual({ in: ["success", "failed"] });
    expect(callArgs.where.status.in).not.toContain("pending");
  });
});

describe("startWebhookWorker lifecycle (#379)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("returns a stop function that unregisters the transfer:new listener and clears timer", () => {
    const initialListeners = transferEmitter.listenerCount("transfer:new");

    const stopWorker = startWebhookWorker();

    expect(transferEmitter.listenerCount("transfer:new")).toBe(initialListeners + 1);
    expect(typeof stopWorker).toBe("function");
    expect(typeof stopWorker.stop).toBe("function");

    // Cleanly stop worker
    stopWorker.stop();

    expect(transferEmitter.listenerCount("transfer:new")).toBe(initialListeners);
  });
});
