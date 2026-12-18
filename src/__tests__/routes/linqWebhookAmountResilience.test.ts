/**
 * Tests for Linq webhook amount resilience (#463).
 *
 * Verifies that when a provider webhook carries an implausible or invalid
 * amountNGN (such as 0 on a failed order, a decimal string, an amount exceeding
 * the ceiling, or non-numeric garbage):
 *   - The event's status is still applied to the order (never discarded).
 *   - Implausible amounts are dropped so settledNGN is not written from them.
 *   - Valid plain decimal strings are converted and stored.
 *   - A failed order with amountNGN 0 writes a MoneyFailure row.
 *   - Skipped amounts increment linq_webhook_skipped_amounts_total with bounded labels.
 *   - Nothing creates an order row for unknown orders.
 */

import express from "express";
import request from "supertest";

type Row = Record<string, any>;

const tables: {
  offrampOrder: Row[];
  ngnOrder: Row[];
  moneyFailure: Row[];
} = {
  offrampOrder: [],
  ngnOrder: [],
  moneyFailure: [],
};

let nextId = 1;

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, val]) => {
    if (val !== null && typeof val === "object" && !(val instanceof Date)) {
      return matches(row, val);
    }
    return row[key] === val;
  });
}

function model(table: keyof typeof tables) {
  return {
    findUnique: jest.fn(async ({ where }: { where: Row }) => {
      await new Promise((resolve) => setImmediate(resolve));
      return tables[table].find((r) => matches(r, where)) ?? null;
    }),
    update: jest.fn(async ({ where, data }: { where: Row; data: Row }) => {
      await new Promise((resolve) => setImmediate(resolve));
      const row = tables[table].find((r) => matches(r, where));
      if (!row) throw Object.assign(new Error("Record not found"), { code: "P2025" });
      Object.assign(row, data, { updatedAt: new Date() });
      return row;
    }),
    create: jest.fn(async ({ data }: { data: Row }) => {
      await new Promise((resolve) => setImmediate(resolve));
      const row = { id: nextId++, createdAt: new Date(), updatedAt: new Date(), ...data };
      tables[table].push(row);
      return row;
    }),
    upsert: jest.fn(async ({ where, create, update }: { where: Row; create: Row; update: Row }) => {
      await new Promise((resolve) => setImmediate(resolve));
      const row = tables[table].find((r) => matches(r, where));
      if (row) {
        const { occurrences, ...rest } = update;
        Object.assign(row, rest, { updatedAt: new Date() });
        if (occurrences?.increment) row.occurrences = (row.occurrences ?? 1) + occurrences.increment;
        return row;
      }
      const created = {
        id: nextId++,
        occurrences: 1,
        createdAt: new Date(),
        updatedAt: new Date(),
        ...create,
      };
      tables[table].push(created);
      return created;
    }),
  };
}

jest.mock("../../db", () => ({
  prisma: {
    offrampOrder: model("offrampOrder"),
    ngnOrder: model("ngnOrder"),
    moneyFailure: model("moneyFailure"),
  },
}));

import { createLinqWebhookRouter } from "../../api/linqWebhook";
import { computeSignature, SIGNATURE_HEADER } from "../../linq/webhook";
import {
  linqWebhookSkippedAmountsTotal,
  _resetMetrics,
} from "../../metrics";

const WEBHOOK_SECRET = "whsec_test_amount_resilience";

function makeApp() {
  const app = express();
  app.use("/webhooks/linq", createLinqWebhookRouter());
  return app;
}

function deliver(app: express.Express, body: Record<string, unknown>) {
  const raw = JSON.stringify(body);
  return request(app)
    .post("/webhooks/linq")
    .set("Content-Type", "application/json")
    .set(SIGNATURE_HEADER, computeSignature(raw, WEBHOOK_SECRET))
    .send(raw);
}

async function reconciled() {
  for (let i = 0; i < 20; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe("Linq webhook implausible amount resilience (Issue #463)", () => {
  beforeEach(() => {
    tables.offrampOrder.length = 0;
    tables.ngnOrder.length = 0;
    tables.moneyFailure.length = 0;
    nextId = 1;
    process.env.NETWORKS = "testnet,mainnet";
    process.env.LINQ_WEBHOOK_SECRET = WEBHOOK_SECRET;
    _resetMetrics();
    jest.spyOn(console, "warn").mockImplementation(() => {});
    jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("applies order.failed with amountNGN: 0, updates status, and records MoneyFailure", async () => {
    const app = makeApp();
    const orderId = "order-fail-zero";
    tables.offrampOrder.push({
      id: nextId++,
      network: "testnet",
      orderId,
      publicId: "pub-1",
      status: "processing",
      settledNGN: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const res = await deliver(app, {
      event: "order.failed",
      orderId,
      status: "failed",
      amountNGN: 0,
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    await reconciled();

    // Order status must be updated to failed
    expect(tables.offrampOrder[0].status).toBe("failed");
    // settledNGN must remain null
    expect(tables.offrampOrder[0].settledNGN).toBeNull();

    // MoneyFailure must be written
    expect(tables.moneyFailure).toHaveLength(1);
    expect(tables.moneyFailure[0]).toMatchObject({
      rail: "offramp",
      kind: "payout_rejected",
      orderId,
      providerCode: "failed",
    });

    // Metric counter for skipped amount with reason 'zero' must be incremented
    const metric = await linqWebhookSkippedAmountsTotal.get();
    const zeroVal = metric.values.find((v) => v.labels.reason === "zero")?.value ?? 0;
    expect(zeroVal).toBe(1);
  });

  it("updates status and leaves settledNGN alone when amountNGN is above ceiling", async () => {
    const app = makeApp();
    const orderId = "order-above-ceiling";
    tables.offrampOrder.push({
      id: nextId++,
      network: "testnet",
      orderId,
      publicId: "pub-2",
      status: "processing",
      settledNGN: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const res = await deliver(app, {
      event: "order.completed",
      orderId,
      status: "completed",
      amountNGN: 150_000_000,
    });
    expect(res.status).toBe(200);
    await reconciled();

    expect(tables.offrampOrder[0].status).toBe("completed");
    expect(tables.offrampOrder[0].settledNGN).toBeNull();

    const metric = await linqWebhookSkippedAmountsTotal.get();
    const outOfBandVal = metric.values.find((v) => v.labels.reason === "out_of_band")?.value ?? 0;
    expect(outOfBandVal).toBe(1);
  });

  it("accepts a plain decimal string amount and stores it in settledNGN", async () => {
    const app = makeApp();
    const orderId = "order-string-amount";
    tables.offrampOrder.push({
      id: nextId++,
      network: "testnet",
      orderId,
      publicId: "pub-3",
      status: "processing",
      settledNGN: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const res = await deliver(app, {
      event: "order.completed",
      orderId,
      status: "completed",
      amountNGN: "5000.50",
    });
    expect(res.status).toBe(200);
    await reconciled();

    expect(tables.offrampOrder[0].status).toBe("completed");
    expect(tables.offrampOrder[0].settledNGN).toBe("5000.5");

    // No skipped amount recorded for valid decimal string
    const metric = await linqWebhookSkippedAmountsTotal.get();
    expect(metric.values).toHaveLength(0);
  });

  it("does not drop status when amountNGN is nonsense/garbage, leaving settledNGN alone", async () => {
    const app = makeApp();
    const orderId = "order-nonsense-amount";
    tables.offrampOrder.push({
      id: nextId++,
      network: "testnet",
      orderId,
      publicId: "pub-4",
      status: "processing",
      settledNGN: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const res = await deliver(app, {
      event: "order.completed",
      orderId,
      status: "completed",
      amountNGN: "garbage",
    });
    expect(res.status).toBe(200);
    await reconciled();

    expect(tables.offrampOrder[0].status).toBe("completed");
    expect(tables.offrampOrder[0].settledNGN).toBeNull();

    const metric = await linqWebhookSkippedAmountsTotal.get();
    const nonNumericVal = metric.values.find((v) => v.labels.reason === "non_numeric")?.value ?? 0;
    expect(nonNumericVal).toBe(1);
  });

  it("records MoneyFailure on NGN bill/onramp order when event is failed with amountNGN: 0", async () => {
    const app = makeApp();
    const orderId = "bill-fail-zero";
    tables.ngnOrder.push({
      id: nextId++,
      network: "testnet",
      kind: "bill",
      orderId,
      customerRef: "veil_test",
      walletAddress: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
      coin: "xlm",
      amountStableCoin: "0.68",
      amountNGN: "1000",
      rate: "1470",
      status: "processing",
      settledNGN: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const res = await deliver(app, {
      event: "order.failed",
      orderId,
      status: "failed",
      amountNGN: 0,
    });
    expect(res.status).toBe(200);
    await reconciled();

    expect(tables.ngnOrder[0].status).toBe("failed");
    expect(tables.ngnOrder[0].settledNGN).toBeNull();

    expect(tables.moneyFailure).toHaveLength(1);
    expect(tables.moneyFailure[0]).toMatchObject({
      rail: "bill",
      kind: "order_failed",
      orderId,
      providerCode: "failed",
    });
  });

  it("never creates a row for an unknown order even with implausible amounts", async () => {
    const app = makeApp();
    const res = await deliver(app, {
      event: "order.failed",
      orderId: "unknown-order-id",
      status: "failed",
      amountNGN: 0,
    });
    expect(res.status).toBe(200);
    await reconciled();

    expect(tables.offrampOrder).toHaveLength(0);
    expect(tables.ngnOrder).toHaveLength(0);
    expect(tables.moneyFailure).toHaveLength(0);
  });
});
