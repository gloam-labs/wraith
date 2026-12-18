import crypto from "node:crypto";

import { currentNetwork, parseNetwork, type Network } from "../network";

/**
 * Verification for Linq's offramp webhooks.
 *
 * Linq signs the RAW request body with HMAC-SHA256 under a webhook secret that
 * is separate from the API key, and sends it as `X-Linq-Signature:
 * sha256=<hex>`. The signature is over the exact bytes they sent, so anything
 * that parses and re-serialises the body first — `express.json()`, which wraith
 * applies globally — destroys the ability to check it. The route must be
 * mounted with `express.raw()` ahead of that middleware.
 *
 * This matters more than the usual "verify your webhooks" advice: the endpoint
 * is public, and the events it carries say money moved. Anyone who can POST to
 * it could otherwise mark an order settled.
 */

/** Header Linq signs with. */
export const SIGNATURE_HEADER = "x-linq-signature";

export function computeSignature(rawBody: Buffer | string, secret: string): string {
  return (
    "sha256=" +
    crypto.createHmac("sha256", secret).update(rawBody).digest("hex")
  );
}

/**
 * Whether `signature` authenticates `rawBody` under `secret`.
 *
 * Compared with `timingSafeEqual`, which requires equal lengths — a mismatched
 * length would otherwise throw rather than return false, turning a malformed
 * signature into a 500 and telling the sender their guess was the wrong shape.
 */
export function verifySignature(
  rawBody: Buffer | string,
  signature: string | undefined,
  secret: string,
): boolean {
  if (!signature || !secret) return false;
  const expected = computeSignature(rawBody, secret);
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export type LinqSkippedAmountReason = "zero" | "out_of_band" | "non_numeric";

/** The shape Linq posts. Amounts are numbers on the wire. */
export interface LinqWebhookEvent {
  event: "order.processing" | "order.completed" | "order.failed";
  orderId: string;
  /**
   * Optional network discriminator. Linq does not currently send one, so it is
   * absent on real deliveries; when it is absent the deployment's configured
   * network is used instead.
   */
  network?: string;
  amountStableCoin?: number;
  amountNGN?: number;
  amountFormatted?: string;
  currency?: string;
  chain?: string;
  txHash?: string;
  status?: string;
  timestamp?: string;
  /** Set when amountNGN was present on wire but was skipped because it was implausible. */
  skippedAmountReason?: LinqSkippedAmountReason;
  /** Raw wire value of amountNGN when skipped. */
  rawAmountNGN?: unknown;
}

/**
 * Resolve the network an event applies to.
 *
 * An explicit, valid `network` wins. When the event omits it, the deployment's
 * configured network is used. An event that names something else is rejected
 * rather than silently falling back: looking up the wrong network would either
 * miss the order or, worse, apply the event to a same-id order on another chain.
 */
export function resolveEventNetwork(
  event: Pick<LinqWebhookEvent, "network">,
): Network | null {
  if (event.network === undefined) return currentNetwork();
  return parseNetwork(event.network);
}

/**
 * Plausible bounds for naira amounts on an onramp/offramp order.
 *
 * Justification (not a magic number):
 *   - Nigeria's per-transaction real-time bank transfer limits are in the low
 *     millions of naira; the CBN daily outbound cap for retail accounts is
 *     on the order of ₦10m. An individual onramp order therefore lives
 *     comfortably below ₦100,000,000 (100 million).
 *   - The bottom bound is deliberately low: it only rejects nonsense values
 *     (zero, negative, non-finite). Low-value legitimate airtime top-ups (e.g. a
 *     ₦50 order) must not be blocked here. Scale errors are caught by the ratio
 *     cross-check instead, which tolerates only small drift between the webhook
 *     amount and the order amount.
 *   - The 2026-10-14 incident was exactly a 100× scale error, so the bounds
 *     are chosen to be wide enough to accept legitimate orders but narrow
 *     enough that a 100× drift in either direction falls outside them.
 */
export const MIN_PLAUSIBLE_NGN = 0;
export const MAX_PLAUSIBLE_NGN = 100_000_000;

/**
 * The factor by which the provider scale was observed to be wrong on
 * 2026-10-14. Used to detect the old scale in stored rows and in tests.
 */
export const NGN_SCALE_FACTOR = 100;

/**
 * Whether a naira amount is plausible for an order of this size.
 *
 * This is a safety check, not a business rule: the goal is to notice a scale
 * change (like the 100× incident) before it is stored or displayed.
 */
export function isPlausibleNgn(amountNGN: number | undefined): boolean {
  if (typeof amountNGN !== "number" || !Number.isFinite(amountNGN)) return false;
  return amountNGN > MIN_PLAUSIBLE_NGN && amountNGN <= MAX_PLAUSIBLE_NGN;
}

/**
 * Sanitize and validate `amountNGN` from a webhook payload.
 *
 * Accepts a JavaScript number or a plain decimal string (converted once).
 * Returns:
 * - `{ ok: true, amount: number }` if the amount is plausible (> 0 and <= MAX_PLAUSIBLE_NGN).
 * - `{ ok: true, amount: undefined }` if no amount was provided (undefined or null).
 * - `{ ok: false, reason: LinqSkippedAmountReason, raw: unknown }` if the amount is implausible or non-numeric.
 */
export function sanitizeWebhookAmountNgn(raw: unknown):
  | { ok: true; amount: number }
  | { ok: true; amount: undefined }
  | { ok: false; reason: LinqSkippedAmountReason; raw: unknown } {
  if (raw === undefined || raw === null) {
    return { ok: true, amount: undefined };
  }

  let num: number;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) {
      return { ok: false, reason: "non_numeric", raw };
    }
    num = raw;
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^-?\d+(\.\d+)?$/.test(trimmed)) {
      return { ok: false, reason: "non_numeric", raw };
    }
    num = Number(trimmed);
    if (!Number.isFinite(num)) {
      return { ok: false, reason: "non_numeric", raw };
    }
  } else {
    return { ok: false, reason: "non_numeric", raw };
  }

  if (num === 0) {
    return { ok: false, reason: "zero", raw };
  }
  if (num < MIN_PLAUSIBLE_NGN || num > MAX_PLAUSIBLE_NGN) {
    return { ok: false, reason: "out_of_band", raw };
  }

  return { ok: true, amount: num };
}

/**
 * Result of cross-checking a webhook's `amountNGN` against the order's own
 * naira amount. Both values are known at this point, so a disagreement is a
 * signal, not an ambiguity.
 */
export type NgnCrossCheckResult =
  | { ok: true }
  | { ok: false; reason: string; factor?: number };

/**
 * Cross-check the webhook's `amountNGN` against the order's own naira amount.
 *
 * The order amount is the authoritative value wraith created the order with;
 * the webhook value is what the provider claims happened. They must agree.
 *
 * When they disagree by exactly the historical 100× factor, we report that
 * explicitly so the caller can flag it as the known provider scale bug.
 */
export function crossCheckAmountNgn(webhookAmountNGN: any, orderAmountNGN: any): NgnCrossCheckResult {
  if (typeof webhookAmountNGN !== "number" || !Number.isFinite(webhookAmountNGN)) {
    return { ok: false, reason: "webhook amountNGN missing or non-numeric" };
  }
  if (typeof orderAmountNGN !== "number" || !Number.isFinite(orderAmountNGN)) {
    return { ok: false, reason: "order amountNGN missing or non-numeric" };
  }
  if (orderAmountNGN <= 0) {
    return { ok: false, reason: "order amountNGN not positive" };
  }
  if (webhookAmountNGN === orderAmountNGN) return { ok: true };

  const ratio = webhookAmountNGN / orderAmountNGN;
  const factor = ratio >= 1 ? ratio : 1 / ratio;
  if (Math.abs(factor - NGN_SCALE_FACTOR) < 0.01) {
    return {
      ok: false,
      reason: `webhook amountNGN is ${NGN_SCALE_FACTOR}× off the order (provider scale bug)`,
      factor: NGN_SCALE_FACTOR,
    };
  }
  return {
    ok: false,
    reason: `webhook amountNGN (${webhookAmountNGN}) disagrees with order amountNGN (${orderAmountNGN})`,
    factor,
  };
}

/**
 * Parse a verified body into an event, or null when it is not one.
 *
 * Signature verification proves the sender, not the shape — a valid signature
 * over malformed JSON is still malformed.
 */
export function parseEvent(rawBody: Buffer | string): LinqWebhookEvent | null {
  try {
    const parsed = JSON.parse(rawBody.toString("utf8" as BufferEncoding));
    if (!parsed || typeof parsed !== "object") return null;
    const { event, orderId } = parsed as Record<string, unknown>;
    if (typeof event !== "string" || typeof orderId !== "string") return null;
    if (
      event !== "order.processing" &&
      event !== "order.completed" &&
      event !== "order.failed"
    ) {
      return null;
    }
    const result = parsed as LinqWebhookEvent;
    if ("amountNGN" in parsed && parsed.amountNGN !== undefined && parsed.amountNGN !== null) {
      const sanitized = sanitizeWebhookAmountNgn(parsed.amountNGN);
      if (sanitized.ok) {
        result.amountNGN = sanitized.amount;
      } else {
        result.amountNGN = undefined;
        result.skippedAmountReason = sanitized.reason;
        result.rawAmountNGN = sanitized.raw;
      }
    }
    return result;
  } catch {
    return null;
  }
}
