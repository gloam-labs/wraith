import * as StellarSdk from "@stellar/stellar-sdk";
import type { RawEvent } from "./rpc";
import type { TransferRecord } from "./db";
import { eventsSkippedTotal } from "./metrics";
import type { Network } from "./network";

// ─── Recognised event types ───────────────────────────────────────────────────
// SEP-41 / CAP-67 standard topic[0] symbols
const KNOWN_EVENT_TYPES = new Set(["transfer", "mint", "burn", "clawback"]);

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Safely decode an ScVal to its native JS equivalent using stellar-sdk.
 * Returns null if decoding fails so we can skip malformed events gracefully.
 */
function decode(scVal: StellarSdk.xdr.ScVal): unknown {
  return StellarSdk.scValToNative(scVal);
}

/**
 * Decode an Address ScVal to a Stellar/contract address string (G... or C...).
 * Returns null if the ScVal is not an address type.
 */
function decodeAddress(scVal: StellarSdk.xdr.ScVal): string | null {
  if (scVal.switch() !== StellarSdk.xdr.ScValType.scvAddress()) return null;
  const addr = StellarSdk.Address.fromScVal(scVal);
  return addr.toString();
}

/**
 * Decode an i128 ScVal to a decimal string.
 *
 * Accepts either:
 *   - A bare i128 ScVal (native bigint or number).
 *   - A map containing an i128 under key "amount" (e.g. { amount: i128, to_muxed_id: ... }).
 *
 * Returns a decimal integer string, or null if the value is malformed, void, string,
 * or does not contain a valid integer amount.
 */
function decodeI128(scVal: StellarSdk.xdr.ScVal): string | null {
  if (!scVal) return null;

  let native: unknown;
  try {
    native = StellarSdk.scValToNative(scVal);
  } catch {
    return null;
  }

  // Handle muxed destination map: { amount: i128, to_muxed_id?: ... }
  if (native !== null && typeof native === "object" && !Array.isArray(native)) {
    if (native instanceof Map) {
      native = native.get("amount");
    } else if ("amount" in (native as Record<string, unknown>)) {
      native = (native as Record<string, unknown>).amount;
    } else {
      return null;
    }
  }

  if (typeof native === "bigint") {
    return native.toString();
  }

  if (typeof native === "number" && Number.isInteger(native) && Number.isFinite(native)) {
    return BigInt(native).toString();
  }

  return null;
}

// ─── Main parser ──────────────────────────────────────────────────────────────

/**
 * Parse a single raw RPC event into a normalised TransferRecord.
 *
 * SEP-41 event structures:
 *
 *   transfer:
 *     topics[0] = Symbol("transfer")
 *     topics[1] = Address(from)
 *     topics[2] = Address(to)
 *     value     = i128(amount)
 *
 *   mint:
 *     topics[0] = Symbol("mint")
 *     topics[1] = Address(admin)   ← NOT the from for our purposes
 *     topics[2] = Address(to)
 *     value     = i128(amount)
 *
 *   burn:
 *     topics[0] = Symbol("burn")
 *     topics[1] = Address(from)
 *     value     = i128(amount)
 *
 *   clawback:
 *     topics[0] = Symbol("clawback")
 *     topics[1] = Address(from)    ← the account being clawed back
 *     value     = i128(amount)
 *
 * Returns null if the event is not a recognised token event or is malformed.
 */
export function parseEvent(
  raw: RawEvent
): TransferRecord | null {
  const { topic, value, contractId, ledger, ledgerClosedAt, txHash, id: eventId } = raw;

  // ── Sanity checks ─────────────────────────────────────────
  if (!topic || topic.length === 0) return null;

  // topics[0] must be a Symbol naming the event type
  const eventTypeDec = decode(topic[0]);
  if (typeof eventTypeDec !== "string") return null;
  const eventType = eventTypeDec.toLowerCase();
  if (!KNOWN_EVENT_TYPES.has(eventType)) return null;

  // ── Decode amount (value) ─────────────────────────────────
  const amount = decodeI128(value);
  if (amount === null) {
    throw new Error(`Malformed ${eventType} event: invalid amount`);
  }

  // ── Decode addresses by event type ───────────────────────
  let fromAddress: string | null = null;
  let toAddress: string | null = null;

  if (eventType === "transfer") {
    // topics[1] = from, topics[2] = to
    if (topic.length < 3) {
      throw new Error(`Malformed transfer event: expected at least 3 topics, got ${topic.length}`);
    }
    fromAddress = decodeAddress(topic[1]);
    toAddress = decodeAddress(topic[2]);
    if (!fromAddress || !toAddress) {
      throw new Error("Malformed transfer event: invalid from/to address");
    }

  } else if (eventType === "mint") {
    // Old layout: ["mint", admin, to] (topic[1] = admin, topic[2] = to recipient)
    // CAP-67 / Protocol 23 layouts:
    //   - Non-SAC: ["mint", to] (topic[1] = to recipient)
    //   - SAC:     ["mint", to, asset] (topic[1] = to recipient, topic[2] = asset string/symbol)
    if (topic.length < 2) {
      throw new Error(`Malformed mint event: expected at least 2 topics, got ${topic.length}`);
    }

    if (topic.length >= 3) {
      const candidateTo = decodeAddress(topic[2]);
      if (candidateTo) {
        toAddress = candidateTo;
      } else {
        toAddress = decodeAddress(topic[1]);
      }
    } else {
      toAddress = decodeAddress(topic[1]);
    }

    if (!toAddress) {
      throw new Error("Malformed mint event: invalid to address");
    }
    // fromAddress stays null — it's a mint, no sender

  } else if (eventType === "clawback") {
    // Old layout: ["clawback", admin, from] (topic[1] = admin, topic[2] = from holder)
    // CAP-67 / Protocol 23 layouts:
    //   - Non-SAC: ["clawback", from] (topic[1] = from holder)
    //   - SAC:     ["clawback", from, asset] (topic[1] = from holder, topic[2] = asset string/symbol)
    if (topic.length < 2) {
      throw new Error(`Malformed clawback event: expected at least 2 topics, got ${topic.length}`);
    }

    if (topic.length >= 3) {
      const candidateFrom = decodeAddress(topic[2]);
      if (candidateFrom) {
        fromAddress = candidateFrom;
      } else {
        fromAddress = decodeAddress(topic[1]);
      }
    } else {
      fromAddress = decodeAddress(topic[1]);
    }

    if (!fromAddress) {
      throw new Error("Malformed clawback event: invalid from address");
    }
    // toAddress stays null

  } else if (eventType === "burn") {
    // topics[1] = from (the holder being burned)
    if (topic.length < 2) {
      throw new Error(`Malformed burn event: expected at least 2 topics, got ${topic.length}`);
    }
    fromAddress = decodeAddress(topic[1]);
    if (!fromAddress) {
      throw new Error("Malformed burn event: invalid from address");
    }
    // toAddress stays null
  }

  return {
    contractId,
    eventType,
    fromAddress,
    toAddress,
    amount,
    ledger,
    ledgerClosedAt: new Date(ledgerClosedAt),
    txHash,
    eventId,
  };
}

/**
 * Parse a batch of raw events, skipping unrecognised or malformed ones.
 *
 * `parseEvent` throws on malformed token events; one such event must not fail
 * the whole batch, or the indexer retries the same ledger range forever.
 *
 * `network` is required so `events_skipped_total` can be pinned to a chain in
 * a process that runs a testnet loop and a mainnet loop simultaneously.
 */
export function parseEvents(rawEvents: RawEvent[], network: Network): TransferRecord[] {
  const records: TransferRecord[] = [];
  let skipped = 0;
  let failed = 0;

  for (const raw of rawEvents) {
    let record: TransferRecord | null;
    try {
      record = parseEvent(raw);
    } catch (err) {
      failed++;
      console.warn(`[parser] Failed to decode event ${raw.id}: ${(err as Error).message}`);
      continue;
    }
    if (record) {
      records.push(record);
    } else {
      skipped++;
    }
  }

  if (skipped > 0) {
    eventsSkippedTotal.inc({ network, reason: "unrecognised" }, skipped);
    console.debug(`[parser] Skipped ${skipped} non-token events out of ${rawEvents.length}`);
  }
  if (failed > 0) {
    eventsSkippedTotal.inc({ network, reason: "malformed" }, failed);
    console.warn(`[parser] Skipped ${failed} malformed events out of ${rawEvents.length}`);
  }

  return records;
}
