/**
 * Tests for linq_webhook_events_total outcome counting (issue #275).
 *
 * Covers all four outcomes the handler can produce:
 *   - bad_signature  — HMAC does not match; body is never read further
 *   - accepted       — signature OK, order found and reconciled (offramp rail)
 *   - accepted       — signature OK, order found and reconciled (NGN rail)
 *   - unknown_order  — signature OK but orderId is in neither table
 *   - reconcile_failed — reconciler throws an unexpected error
 */

import express from "express";
import request from "supertest";
import { _resetMetrics, linqWebhookEventsTotal } from "../metrics";
import { createLinqWebhookRouter } from "../api/linqWebhook";
import { computeSignature, SIGNATURE_HEADER } from "../linq/webhook";

// ─── Mocks ────────────────────────────────────────────────────────────────────

jest.mock("../linq/ngnOrders", () => ({
  reconcileNgnOrder: jest.fn(),
}));
jest.mock("../linq/offrampOrders", () => ({
  reconcileOfframpOrder: jest.fn(),
}));
jest.mock("../linq/moneyFailures", () => ({
  recordMoneyFailure: jest.fn().mockResolvedValue(undefined),
}));

const { reconcileNgnOrder } = require("../linq/ngnOrders") as {
  reconcileNgnOrder: jest.Mock;
};
const { reconcileOfframpOrder } = require("../linq/offrampOrders") as {
  reconcileOfframpOrder: jest.Mock;
};

// ─── Helpers ──────────────────────────────────────────────────────────────────

const SECRET = "whsec_test_outcomes_275";

function buildApp() {
  const app = express();
  app.use("/webhook", createLinqWebhookRouter());
  return app;
}

/** Build a valid, signed request body for a completed order. */
function validBody(orderId = "order-outcomes-test-275"): string {
  return JSON.stringify({
    event: "order.completed",
    orderId,
    amountNGN: 5000,
  });
}

function post(app: ReturnType<typeof buildApp>, body: string, signature?: string) {
  const sig = signature ?? computeSignature(body, SECRET);
  return request(app)
    .post("/webhook")
    .set("Content-Type", "application/json")
    .set(SIGNATURE_HEADER, sig)
    .send(body);
}

// ─── Setup ────────────────────────────────────────────────────────────────────

const app = buildApp();

beforeEach(() => {
  _resetMetrics();
  jest.clearAllMocks();
  process.env.LINQ_WEBHOOK_SECRET = SECRET;
});

afterAll(() => {
  delete process.env.LINQ_WEBHOOK_SECRET;
});

/** Read the current count for a given outcome label. */
async function count(outcome: string): Promise<number> {
  const metrics = await linqWebhookEventsTotal.get();
  const val = metrics.values.find((v) => v.labels.outcome === outcome);
  return val?.value ?? 0;
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("linq_webhook_events_total", () => {
  it("increments bad_signature when the HMAC does not match", async () => {
    const body = validBody();
    const res = await post(app, body, "sha256=0000000000000000000000000000000000000000000000000000000000000000");
    expect(res.status).toBe(401);

    expect(await count("bad_signature")).toBe(1);
    expect(await count("accepted")).toBe(0);
    expect(await count("unknown_order")).toBe(0);
    expect(await count("reconcile_failed")).toBe(0);
  });

  it("does not log the body on a bad signature — only increments the counter", async () => {
    const spy = jest.spyOn(console, "error").mockImplementation(() => {});
    const body = validBody();
    await post(app, body, "sha256=0000000000000000000000000000000000000000000000000000000000000000");

    // No console.error should reference the body content
    for (const call of spy.mock.calls) {
      expect(JSON.stringify(call)).not.toContain("order-outcomes-test-275");
    }
    spy.mockRestore();
    expect(await count("bad_signature")).toBe(1);
  });

  it("increments accepted when the offramp reconciler claims the order", async () => {
    reconcileOfframpOrder.mockResolvedValueOnce(true);

    const res = await post(app, validBody());
    expect(res.status).toBe(200);
    // Wait a tick for the post-response async work
    await new Promise((r) => setImmediate(r));

    expect(await count("accepted")).toBe(1);
    expect(await count("unknown_order")).toBe(0);
    expect(await count("bad_signature")).toBe(0);
    expect(reconcileNgnOrder).not.toHaveBeenCalled();
  });

  it("increments accepted when the NGN reconciler claims the order", async () => {
    reconcileOfframpOrder.mockResolvedValueOnce(false);
    reconcileNgnOrder.mockResolvedValueOnce(true);

    const res = await post(app, validBody());
    expect(res.status).toBe(200);
    await new Promise((r) => setImmediate(r));

    expect(await count("accepted")).toBe(1);
    expect(await count("unknown_order")).toBe(0);
  });

  it("increments unknown_order when neither reconciler claims the order", async () => {
    reconcileOfframpOrder.mockResolvedValueOnce(false);
    reconcileNgnOrder.mockResolvedValueOnce(false);

    const res = await post(app, validBody());
    expect(res.status).toBe(200);
    await new Promise((r) => setImmediate(r));

    expect(await count("unknown_order")).toBe(1);
    expect(await count("accepted")).toBe(0);
  });

  it("increments reconcile_failed when the reconciler throws", async () => {
    reconcileOfframpOrder.mockRejectedValueOnce(new Error("db timeout"));

    const res = await post(app, validBody());
    expect(res.status).toBe(200);
    await new Promise((r) => setImmediate(r));

    expect(await count("reconcile_failed")).toBe(1);
    expect(await count("accepted")).toBe(0);
  });

  it("counts each outcome independently across multiple requests", async () => {
    reconcileOfframpOrder.mockResolvedValueOnce(true);
    reconcileOfframpOrder.mockResolvedValueOnce(false);
    reconcileNgnOrder.mockResolvedValueOnce(false);

    await post(app, validBody("order-a-275")); // accepted via offramp
    await post(app, validBody("order-b-275")); // unknown
    await post(app, validBody("order-c-275"), "sha256=0000000000000000000000000000000000000000000000000000000000000000"); // bad sig
    await new Promise((r) => setImmediate(r));

    expect(await count("accepted")).toBe(1);
    expect(await count("unknown_order")).toBe(1);
    expect(await count("bad_signature")).toBe(1);
    expect(await count("reconcile_failed")).toBe(0);
  });
});
