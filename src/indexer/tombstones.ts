/**
 * Contract tombstones — liveness tracking for expired contract storage (#444).
 *
 * Soroban persistent state is not permanent: every contract's instance ledger
 * entry carries a `liveUntilLedger`. Once the network's current ledger passes
 * that value the entry is archived and the contract effectively disappears —
 * its storage can no longer be read without a restore. Downstream consumers
 * that cached a contract's events need a signal that this has happened, so when
 * we observe an expiry we emit a *tombstone* row.
 *
 * Detection strategy (mirrors sac-detect's instance lookup, #136, #444):
 *   1. Read the contract instance ledger entry (ContractData keyed by
 *      `ScVal::LedgerKeyContractInstance`) and pull its `liveUntilLedgerSeq`.
 *   2. Distinguish four outcomes:
 *      - `live`: entry exists and currentLedger <= liveUntilLedger
 *      - `expired`: entry exists and currentLedger > liveUntilLedger
 *      - `not_found`: entry does not exist (404 from getContractData / evicted)
 *      - `failed`: RPC network/transport error (connection error, timeout, 5xx)
 *   3. If `not_found`:
 *      - If seen live before: storage was evicted by the network; tombstone it.
 *      - If never seen live: configuration mistake; log once at warn level; do not tombstone.
 *   4. If `live`:
 *      - Mark seen live.
 *      - If previously tombstoned, record restoration with additive `restoredLedger`.
 *   5. Limit in-flight lookups via a worker pool (TOMBSTONE_CONCURRENCY, default 8).
 *   6. Count outcomes via `tombstone_checks_total{network, outcome}`.
 */

import { xdr } from "@stellar/stellar-sdk";
import { getRpc } from "../rpc";
import { prisma } from "../db";
import { resolveNetwork, type Network } from "../network";
import { recordTombstoneCheck } from "../metrics";

// ─── Types ────────────────────────────────────────────────────────────────────

export type TombstoneOutcome = "live" | "expired" | "not_found" | "failed";

export type LivenessCheckResult =
  | { outcome: "live"; liveUntilLedger: number }
  | { outcome: "expired"; liveUntilLedger: number }
  | { outcome: "not_found" }
  | { outcome: "failed" };

/**
 * Liveness of a single contract's instance entry at a point in time.
 * `liveUntilLedger` is null when the entry has no TTL / could not be resolved.
 */
export interface ContractLiveness {
  contractId: string;
  outcome: TombstoneOutcome;
  liveUntilLedger: number | null;
}

/** A tombstone ready to be persisted. */
export interface TombstoneRecord {
  contractId: string;
  liveUntilLedger: number;
  detectedLedger: number;
}

// ─── Concurrency Configuration ───────────────────────────────────────────────

export const DEFAULT_TOMBSTONE_CONCURRENCY = 8;

export function resolveTombstoneConcurrency(): number {
  const raw = process.env.TOMBSTONE_CONCURRENCY;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_TOMBSTONE_CONCURRENCY;
}

// ─── State: Seen Live & Warned Contracts ───────────────────────────────────────

/**
 * Contracts wraith has observed live or with a known TTL, keyed by `${network}:${contractId}`.
 * Value is the last observed `liveUntilLedger`.
 */
const seenLiveContracts = new Map<string, number>();

/**
 * Missing contracts that have already produced a warn log, to ensure at-most-once
 * warning per process for mistyped watch lists.
 */
const warnedNotFoundContracts = new Set<string>();

/** Test-only: reset in-memory state. */
export function _resetTombstoneStateForTests(): void {
  seenLiveContracts.clear();
  warnedNotFoundContracts.clear();
}

/** Check whether wraith has seen this contract live before. */
export function isContractSeenLive(contractId: string, network = "testnet"): boolean {
  return seenLiveContracts.has(`${network}:${contractId}`);
}

/** Mark a contract as seen live with its liveUntilLedger. */
export function markContractSeenLive(
  contractId: string,
  liveUntilLedger: number,
  network = "testnet",
): void {
  seenLiveContracts.set(`${network}:${contractId}`, liveUntilLedger);
}

// ─── Pure helpers ─────────────────────────────────────────────────────────────

/**
 * True when a contract instance has expired relative to `currentLedger`.
 *
 * An entry is live *through* its `liveUntilLedger`, so it is only expired once
 * the current ledger has moved strictly past it. A null TTL (unknown / no entry)
 * is never treated as expired — we don't tombstone on missing information.
 */
export function isExpired(
  liveUntilLedger: number | null,
  currentLedger: number,
): boolean {
  if (liveUntilLedger === null) return false;
  return currentLedger > liveUntilLedger;
}

/**
 * Build a tombstone for an expired contract, or null if it is still live (or its
 * TTL is unknown). Keeping this pure makes the expiry rule trivially testable.
 */
export function tombstoneFor(
  liveness: ContractLiveness,
  currentLedger: number,
  network?: Network,
): TombstoneRecord | null {
  const net = resolveNetwork(network);

  const isExp =
    liveness.outcome === "expired" ||
    (liveness.outcome !== "not_found" &&
      liveness.outcome !== "failed" &&
      isExpired(liveness.liveUntilLedger, currentLedger));

  if (isExp && liveness.liveUntilLedger !== null) {
    return {
      contractId: liveness.contractId,
      liveUntilLedger: liveness.liveUntilLedger,
      detectedLedger: currentLedger,
    };
  }

  // An entry that was seen live before and now returns not_found has been evicted.
  // Eviction is proof the storage was not restored in time — emit a tombstone.
  if (liveness.outcome === "not_found" && isContractSeenLive(liveness.contractId, net)) {
    const lastLive = seenLiveContracts.get(`${net}:${liveness.contractId}`) ?? (currentLedger - 1);
    return {
      contractId: liveness.contractId,
      liveUntilLedger: lastLive,
      detectedLedger: currentLedger,
    };
  }

  return null;
}

// ─── TTL fetch ────────────────────────────────────────────────────────────────

/**
 * Resolve the liveness of a contract's instance entry. Injectable for testing.
 * Accepts either a structured LivenessCheckResult, a number (TTL), or null.
 */
export type TtlFetcher = (
  contractId: string,
  network?: Network,
  currentLedger?: number,
) => Promise<LivenessCheckResult | number | null>;

export async function fetchLiveUntilLedger(
  contractId: string,
  network?: Network,
  currentLedger = 0,
): Promise<LivenessCheckResult> {
  const net = resolveNetwork(network);
  try {
    // getRpc(network), not getRpc(): each loop must ask its own chain.
    const entry = await getRpc(net).getContractData(
      contractId,
      xdr.ScVal.scvLedgerKeyContractInstance(),
    );
    const liveUntil = entry.liveUntilLedgerSeq ?? null;
    if (liveUntil === null) {
      return { outcome: "not_found" };
    }
    if (currentLedger > 0 && currentLedger > liveUntil) {
      return { outcome: "expired", liveUntilLedger: liveUntil };
    }
    return { outcome: "live", liveUntilLedger: liveUntil };
  } catch (err: unknown) {
    // In @stellar/stellar-sdk, getContractData throws `{ code: 404, message: "Contract data not found..." }`
    // when an entry is not present in Soroban ledger entries.
    const anyErr = err as { code?: number; status?: number; message?: string } | undefined;
    if (
      anyErr &&
      (anyErr.code === 404 ||
        anyErr.status === 404 ||
        (typeof anyErr.message === "string" && anyErr.message.includes("Contract data not found")))
    ) {
      return { outcome: "not_found" };
    }
    return { outcome: "failed" };
  }
}

/**
 * Read liveness for a set of contracts using a worker pool bounded by `concurrency`.
 * De-duplicates IDs so each unique contract is looked up at most once.
 */
export async function fetchLiveness(
  contractIds: Iterable<string>,
  fetchTtl: TtlFetcher = fetchLiveUntilLedger,
  network?: Network,
  currentLedger = 0,
  concurrency = resolveTombstoneConcurrency(),
): Promise<ContractLiveness[]> {
  const net = resolveNetwork(network);
  const unique = [...new Set(contractIds)];
  const results: ContractLiveness[] = new Array(unique.length);
  let next = 0;

  async function worker(): Promise<void> {
    while (next < unique.length) {
      const idx = next++;
      const contractId = unique[idx];
      let outcome: TombstoneOutcome = "failed";
      let liveUntilLedger: number | null = null;

      try {
        const res = await fetchTtl(contractId, net, currentLedger);
        if (res === null || res === undefined) {
          outcome = "not_found";
        } else if (typeof res === "number") {
          liveUntilLedger = res;
          outcome = currentLedger > 0 && isExpired(res, currentLedger) ? "expired" : "live";
        } else if (typeof res === "object" && "outcome" in res) {
          outcome = res.outcome;
          if ("liveUntilLedger" in res && typeof res.liveUntilLedger === "number") {
            liveUntilLedger = res.liveUntilLedger;
          }
        }
      } catch {
        outcome = "failed";
      }

      // Telemetry: count each outcome
      recordTombstoneCheck(net, outcome);

      // Memory tracking & warning
      if (outcome === "live" && liveUntilLedger !== null) {
        markContractSeenLive(contractId, liveUntilLedger, net);
      } else if (outcome === "expired" && liveUntilLedger !== null) {
        markContractSeenLive(contractId, liveUntilLedger, net);
      } else if (outcome === "not_found") {
        if (!isContractSeenLive(contractId, net)) {
          const warnKey = `${net}:${contractId}`;
          if (!warnedNotFoundContracts.has(warnKey)) {
            warnedNotFoundContracts.add(warnKey);
            console.warn(
              `[tombstone/${net}] Contract ${contractId} not found and was never seen live (likely configuration mistake)`,
            );
          }
        }
      }

      results[idx] = { contractId, outcome, liveUntilLedger };
    }
  }

  const workerCount = Math.min(Math.max(1, concurrency), unique.length);
  await Promise.all(Array.from({ length: workerCount }, worker));
  return results;
}

// ─── Detection ──────────────────────────────────────────────────────────────

/**
 * Compute the tombstones owed for a batch of contracts at `currentLedger`.
 * Pure-ish: does no DB writes.
 */
export async function detectExpiredContracts(
  contractIds: Iterable<string>,
  currentLedger: number,
  fetchTtl: TtlFetcher = fetchLiveUntilLedger,
  network?: Network,
  concurrency = resolveTombstoneConcurrency(),
): Promise<TombstoneRecord[]> {
  const net = resolveNetwork(network);
  const liveness = await fetchLiveness(contractIds, fetchTtl, net, currentLedger, concurrency);
  return liveness
    .map((l) => tombstoneFor(l, currentLedger, net))
    .filter((t): t is TombstoneRecord => t !== null);
}

// ─── Persistence ──────────────────────────────────────────────────────────────

/**
 * Idempotently insert tombstone rows. Conflicts on (network, contractId) are ignored.
 */
export async function insertTombstones(
  records: TombstoneRecord[],
  network?: Network,
): Promise<number> {
  if (records.length === 0) return 0;

  const net = resolveNetwork(network);
  const result = await prisma.contractTombstone.createMany({
    data: records.map((record) => ({ ...record, network: net })),
    skipDuplicates: true,
  });

  return result.count;
}

/**
 * Record restored contracts when a previously tombstoned contract is observed live again.
 * Updates restoredLedger without deleting the original row.
 */
export async function restoreTombstonedContracts(
  contractIds: Iterable<string>,
  currentLedger: number,
  network?: Network,
): Promise<number> {
  const ids = [...new Set(contractIds)];
  if (ids.length === 0) return 0;

  // Defensive check for mocks that only define createMany
  if (typeof prisma?.contractTombstone?.updateMany !== "function") {
    return 0;
  }

  const net = resolveNetwork(network);
  const result = await prisma.contractTombstone.updateMany({
    where: {
      network: net,
      contractId: { in: ids },
      restoredLedger: null,
    },
    data: {
      restoredLedger: currentLedger,
    },
  });

  return result?.count ?? 0;
}

/**
 * Detect expired contracts at `currentLedger` and persist a tombstone for each.
 * Also checks live contracts and marks any previously tombstoned contracts as restored.
 */
export async function tombstoneExpiredContracts(
  contractIds: Iterable<string>,
  currentLedger: number,
  fetchTtl: TtlFetcher = fetchLiveUntilLedger,
  network?: Network,
  concurrency = resolveTombstoneConcurrency(),
): Promise<{ tombstones: TombstoneRecord[]; inserted: number; restored?: number }> {
  const net = resolveNetwork(network);
  const liveness = await fetchLiveness(contractIds, fetchTtl, net, currentLedger, concurrency);

  const tombstones = liveness
    .map((l) => tombstoneFor(l, currentLedger, net))
    .filter((t): t is TombstoneRecord => t !== null);

  const inserted = await insertTombstones(tombstones, net);

  const liveContractIds = liveness
    .filter((l) => l.outcome === "live")
    .map((l) => l.contractId);

  const restored = await restoreTombstonedContracts(liveContractIds, currentLedger, net);

  if (inserted > 0) {
    console.log(
      `[tombstone/${net}] ${inserted} contract(s) tombstoned at ledger ${currentLedger}`,
    );
  }
  if (restored > 0) {
    console.log(
      `[tombstone/${net}] ${restored} contract(s) restored at ledger ${currentLedger}`,
    );
  }

  return { tombstones, inserted, restored };
}
