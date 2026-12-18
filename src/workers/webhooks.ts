import crypto from "crypto";
import { prisma } from "../db";
import { transferEmitter } from "../events";
import type { TransferEvent } from "../events";

// ─── Config ───────────────────────────────────────────────────────────────────
const MAX_ATTEMPTS = 5;

/**
 * Exponential backoff delays (seconds) indexed by attempt number (1-based).
 * Attempt 1 = immediate, 2 = 30s, 3 = 5min, 4 = 30min, 5 = 2h
 */
const BACKOFF_SECONDS = [0, 30, 300, 1800, 7200];

// How often the retry loop scans for due deliveries (ms)
export const RETRY_POLL_MS = 15_000;

// Short grace time for initial attempt before retry loop considers an attempts=0 row stranded
export const GRACE_PERIOD_MS = 60_000;
export const ATTEMPTS_ZERO_GRACE_MS = GRACE_PERIOD_MS;

// Pruning retention in days for finished deliveries (success or failed)
export const RETENTION_DAYS = 7;
export const WEBHOOK_RETENTION_DAYS = RETENTION_DAYS;

// Concurrency limit for sweeps
export const MAX_CONCURRENT_DELIVERIES = 5;

// Optimistic claim lease duration (ms) pushed forward during processing
export const CLAIM_LEASE_MS = 120_000;

// ─── Types ────────────────────────────────────────────────────────────────────
interface WebhookFilter {
  contract?:   string;
  from?:       string;
  to?:         string;
  min_amount?: string; // decimal string — compared as BigInt
}

// ─── HMAC signing ─────────────────────────────────────────────────────────────
/**
 * Sign a JSON string with the subscription's secret.
 * Produces the value for the X-Wraith-Signature header.
 */
export function signPayload(secret: string, body: string): string {
  const hmac = crypto.createHmac("sha256", secret);
  hmac.update(body);
  return "sha256=" + hmac.digest("hex");
}

// ─── Filter evaluation ────────────────────────────────────────────────────────
/**
 * Returns true when a transfer matches the subscription's filter.
 * A null/empty filter matches everything.
 */
export function matchesFilter(
  transfer: TransferEvent,
  filter: WebhookFilter | null | undefined
): boolean {
  if (!filter) return true;
  if (filter.contract   && transfer.contractId   !== filter.contract)   return false;
  if (filter.from       && transfer.fromAddress  !== filter.from)       return false;
  if (filter.to         && transfer.toAddress    !== filter.to)         return false;
  if (filter.min_amount && BigInt(transfer.amount) < BigInt(filter.min_amount)) return false;
  return true;
}

// ─── Single delivery attempt ──────────────────────────────────────────────────
/**
 * POST the payload to the subscriber's URL and update the delivery row.
 * Schedules a retry if the attempt fails and attempts < MAX_ATTEMPTS.
 */
export async function attemptDelivery(deliveryId: number): Promise<void> {
  const delivery = await prisma.webhookDelivery.findUnique({
    where: { id: deliveryId },
    include: { subscription: true },
  });

  if (!delivery || !delivery.subscription.active) return;
  if (delivery.status === "success") return;

  const body    = JSON.stringify(delivery.payload);
  const sig     = signPayload(delivery.subscription.secret, body);
  const attempt = delivery.attempts + 1;

  let statusCode: number | null = null;
  let error: string | null      = null;
  let success                   = false;

  try {
    const res = await fetch(delivery.subscription.url, {
      method:  "POST",
      headers: {
        "Content-Type":       "application/json",
        "X-Wraith-Signature": sig,
        "X-Wraith-Delivery":  String(delivery.id),
      },
      body,
      signal: AbortSignal.timeout(10_000), // 10-second timeout
    });

    statusCode = res.status;
    success    = res.ok;
  } catch (err) {
    error = (err as Error).message;
  }

  const now = new Date();

  if (success) {
    await prisma.webhookDelivery.update({
      where: { id: deliveryId },
      data: {
        status:         "success",
        attempts:       attempt,
        lastStatusCode: statusCode,
        lastError:      null,
        nextRetryAt:    null,
        deliveredAt:    now,
      },
    });
    return;
  }

  // Failed — schedule retry or mark permanently failed
  const canRetry     = attempt < MAX_ATTEMPTS;
  const delaySecs    = canRetry ? BACKOFF_SECONDS[attempt] ?? 7200 : 0;
  const nextRetryAt  = canRetry ? new Date(now.getTime() + delaySecs * 1000) : null;

  await prisma.webhookDelivery.update({
    where: { id: deliveryId },
    data: {
      status:         canRetry ? "pending" : "failed",
      attempts:       attempt,
      lastStatusCode: statusCode,
      lastError:      error ?? `HTTP ${statusCode}`,
      nextRetryAt,
    },
  });

  if (!canRetry) {
    console.warn(
      `[webhooks] Delivery ${deliveryId} permanently failed after ${attempt} attempts`
    );
  }
}

// ─── Enqueue deliveries for a new transfer ────────────────────────────────────
/**
 * Called on every new transfer. Finds matching active subscriptions and
 * creates WebhookDelivery rows, then fires the first attempt immediately.
 */
export async function enqueueDeliveries(transfer: TransferEvent): Promise<void> {
  const subscriptions = await prisma.webhookSubscription.findMany({
    where: { active: true },
  });

  for (const sub of subscriptions) {
    const filter = sub.filter as WebhookFilter | null;
    if (!matchesFilter(transfer, filter)) continue;

    const payload = {
      id:             transfer.eventId,
      contractId:     transfer.contractId,
      eventType:      transfer.eventType,
      fromAddress:    transfer.fromAddress,
      toAddress:      transfer.toAddress,
      amount:         transfer.amount,
      ledger:         transfer.ledger,
      ledgerClosedAt: transfer.ledgerClosedAt,
      txHash:         transfer.txHash,
    };

    const delivery = await prisma.webhookDelivery.create({
      data: {
        subscriptionId: sub.id,
        eventId:        transfer.eventId,
        payload,
        status:         "pending",
        nextRetryAt:    new Date(),
      },
    });

    // Fire immediately — don't await so we don't block the indexer
    attemptDelivery(delivery.id).catch((e) =>
      console.error(`[webhooks] Delivery ${delivery.id} error:`, e)
    );
  }
}

// ─── Retention pruning ────────────────────────────────────────────────────────
/**
 * Deletes finished deliveries (`success` or `failed`) older than retentionDays.
 * Pending deliveries are never deleted.
 */
export async function pruneOldDeliveries(
  retentionDays: number = RETENTION_DAYS
): Promise<number> {
  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
  const result = await prisma.webhookDelivery.deleteMany({
    where: {
      status: { in: ["success", "failed"] },
      createdAt: { lte: cutoff },
    },
  });
  return result.count;
}

// ─── Retry loop / sweep ───────────────────────────────────────────────────────
/**
 * Scans for pending deliveries whose nextRetryAt has passed and reattempts them.
 * - Picks up retries (attempts > 0).
 * - Picks up stranded first attempts (attempts = 0) older than GRACE_PERIOD_MS.
 * - Leaves fresh rows (attempts = 0 inside grace period) untouched.
 * - Uses optimistic concurrency claim (updateMany matching old nextRetryAt and pushing lease forward).
 * - Processes claimed rows with bounded concurrency (MAX_CONCURRENT_DELIVERIES).
 * - Triggers pruning of old finished deliveries.
 */
export async function sweepDueDeliveries(): Promise<number> {
  const now = new Date();
  const graceCutoff = new Date(now.getTime() - GRACE_PERIOD_MS);

  const due = await prisma.webhookDelivery.findMany({
    where: {
      status: "pending",
      nextRetryAt: { lte: now },
      OR: [
        { attempts: { gt: 0 } },
        { attempts: 0, createdAt: { lte: graceCutoff } },
      ],
    },
    take: 50,
    orderBy: { nextRetryAt: "asc" },
  });

  if (due.length === 0) {
    await pruneOldDeliveries().catch((err) =>
      console.error("[webhooks] Prune error:", err)
    );
    return 0;
  }

  let attemptedCount = 0;
  const queue = [...due];
  const concurrency = Math.min(MAX_CONCURRENT_DELIVERIES, queue.length);

  const workers = Array.from({ length: concurrency }, async () => {
    while (queue.length > 0) {
      const delivery = queue.shift();
      if (!delivery) break;

      const leaseExpiry = new Date(Date.now() + CLAIM_LEASE_MS);
      const claim = await prisma.webhookDelivery.updateMany({
        where: {
          id: delivery.id,
          status: "pending",
          nextRetryAt: delivery.nextRetryAt,
        },
        data: {
          nextRetryAt: leaseExpiry,
        },
      });

      if (claim.count === 0) {
        // Another worker or sweep claimed this delivery first
        continue;
      }

      attemptedCount++;
      try {
        await attemptDelivery(delivery.id);
      } catch (e) {
        console.error(`[webhooks] Retry ${delivery.id} error:`, e);
      }
    }
  });

  await Promise.all(workers);

  await pruneOldDeliveries().catch((err) =>
    console.error("[webhooks] Prune error:", err)
  );

  return attemptedCount;
}

export const retryLoop = sweepDueDeliveries;

// ─── Start webhook worker ─────────────────────────────────────────────────────
export interface WebhookWorkerController {
  (): void;
  stop: () => void;
}

/**
 * Wire up the transfer emitter listener and start the retry loop.
 * Call once at application startup (from index.ts).
 * Returns a stop function (and controller) that cleanly halts the retry loop
 * and unregisters the event listener. Timer is unref'd.
 */
export function startWebhookWorker(): WebhookWorkerController {
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  let wakeup: (() => void) | null = null;

  const onTransfer = (transfer: TransferEvent) => {
    enqueueDeliveries(transfer).catch((e) =>
      console.error("[webhooks] Enqueue error:", e)
    );
  };

  transferEmitter.on("transfer:new", onTransfer);

  const loop = async () => {
    while (!stopped) {
      await new Promise<void>((resolve) => {
        wakeup = resolve;
        timer = setTimeout(resolve, RETRY_POLL_MS);
        timer.unref();
      });
      wakeup = null;
      if (stopped) break;

      try {
        await sweepDueDeliveries();
      } catch (err) {
        console.error("[webhooks] Retry loop error:", err);
      }
    }
  };

  loop().catch((e) =>
    console.error("[webhooks] Retry loop crashed:", e)
  );

  console.log("[webhooks] Worker started — listening for transfers");

  const stop = () => {
    stopped = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (wakeup) {
      wakeup();
      wakeup = null;
    }
    transferEmitter.off("transfer:new", onTransfer);
  };

  const controller = stop as WebhookWorkerController;
  controller.stop = stop;
  return controller;
}
