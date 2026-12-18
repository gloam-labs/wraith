/**
 * Stellar Asset Contract (SAC) detection (#136).
 *
 * A SAC is the canonical contract that wraps a *classic* Stellar asset (native
 * XLM or a `CODE:ISSUER` credit) so it can be used from Soroban. Unlike an
 * ordinary Soroban token — whose contract instance points at uploaded Wasm via
 * a code hash — a SAC's instance carries the special "Stellar Asset" executable
 * built into the host. Detecting this lets consumers tell a wrapped classic
 * asset apart from a native Soroban token.
 *
 * Detection strategy:
 *   1. Read the contract's instance ledger entry (the ContractData entry keyed
 *      by `ScVal::LedgerKeyContractInstance`).
 *   2. Inspect its executable: SACs use `ContractExecutableStellarAsset`, Wasm
 *      tokens use `ContractExecutableWasm(hash)`.
 *
 * Results are immutable for the lifetime of a contract, so they are cached in
 * memory keyed by contract ID.
 */

import { xdr } from "@stellar/stellar-sdk";
import { getRpc } from "../rpc";
import { resolveNetwork, type Network } from "../network";

// ─── Known SACs ───────────────────────────────────────────────────────────────
// The native XLM SAC on mainnet and testnet. These are fixed by the network and
// never change, so we short-circuit detection (and any RPC call) for them.
const KNOWN_SAC_IDS = new Set<string>([
  "CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA", // mainnet native XLM
  "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC", // testnet native XLM
]);

// ─── Pure helpers ─────────────────────────────────────────────────────────────

/**
 * True when a contract executable is the built-in Stellar Asset executable
 * (i.e. the contract is a SAC) rather than uploaded Wasm.
 */
export function executableIsSac(executable: xdr.ContractExecutable): boolean {
  return (
    executable.switch().value ===
    xdr.ContractExecutableType.contractExecutableStellarAsset().value
  );
}

/**
 * True when a decoded contract-instance ScVal describes a SAC.
 * Returns false for any non-instance value.
 */
export function instanceValIsSac(val: xdr.ScVal): boolean {
  if (val.switch().value !== xdr.ScValType.scvContractInstance().value) {
    return false;
  }
  return executableIsSac(val.instance().executable());
}

// ─── Instance fetch ───────────────────────────────────────────────────────────

/**
 * Result of fetching a contract's instance:
 * - `xdr.ScVal` or `{ status: "found", val: xdr.ScVal }`: instance exists and was read.
 * - `{ status: "no-instance" }`: contract definitely has no instance entry (clean "no").
 * - `{ status: "failed", error?: unknown }`: RPC/network error or timeout (temporary failure).
 * - `null` | `undefined`: treated as unresolvable / lookup failure (temporary failure).
 */
export type InstanceFetchResult =
  | xdr.ScVal
  | null
  | undefined
  | { status: "found"; val: xdr.ScVal }
  | { status: "no-instance" }
  | { status: "failed"; error?: unknown };

/**
 * Fetches the decoded contract-instance ScVal for a contract, or an
 * {@link InstanceFetchResult} describing whether the instance exists, is missing,
 * or the lookup failed. Injectable for testing.
 */
export type InstanceFetcher = (contractId: string) => Promise<InstanceFetchResult>;

async function fetchInstanceVal(
  contractId: string,
  network?: Network,
): Promise<InstanceFetchResult> {
  try {
    const entry = await getRpc(network).getContractData(
      contractId,
      xdr.ScVal.scvLedgerKeyContractInstance(),
    );
    return entry.val.contractData().val();
  } catch (err: unknown) {
    const msg = String((err as { message?: string })?.message || err || "").toLowerCase();
    // If the error explicitly indicates the ledger entry is not found on a healthy node:
    if (
      msg.includes("not found") ||
      msg.includes("missing entry") ||
      (err as { code?: number })?.code === -32600
    ) {
      return { status: "no-instance" };
    }
    // Missing entry, archived state, timeout, or RPC error — treat as temporary failure.
    return { status: "failed", error: err };
  }
}

// ─── Cached detection ─────────────────────────────────────────────────────────

const cache = new Map<string, boolean>();

/** Failure tracking for exponential backoff on repeated lookup errors (#377). */
export const SAC_DETECT_BASE_BACKOFF_MS = 1_000;
export const SAC_DETECT_MAX_BACKOFF_MS = 60_000;

interface FailureRecord {
  attempts: number;
  nextTryAt: number;
}

const failureBackoff = new Map<string, FailureRecord>();

function recordFailure(key: string, now: number): void {
  const existing = failureBackoff.get(key);
  const attempts = (existing?.attempts ?? 0) + 1;

  // On first failure (attempts === 1), nextTryAt = now (0 delay),
  // so the very next call/batch for this contract tries again immediately.
  // On repeated failures (attempts >= 2), back off exponentially:
  // attempt 2: 1s, attempt 3: 2s, attempt 4: 4s, ..., capped at 60s.
  const delayMs =
    attempts <= 1
      ? 0
      : Math.min(
          SAC_DETECT_BASE_BACKOFF_MS * Math.pow(2, attempts - 2),
          SAC_DETECT_MAX_BACKOFF_MS,
        );

  failureBackoff.set(key, {
    attempts,
    nextTryAt: now + delayMs,
  });
}

/** Cache key — namespaced by network so concurrent loops never share entries. */
const cacheKey = (network: Network, contractId: string) => `${network}:${contractId}`;

/**
 * Detect whether `contractId` is a Stellar Asset Contract. Cached per contract.
 *
 * Real answers (SAC or clean Wasm / no-instance) are cached permanently.
 * Temporary lookup failures return false to keep ingest moving, but are not
 * cached permanently and are retried with exponential backoff on subsequent batches (#377).
 *
 * @param contractId    The C... contract address to classify.
 * @param fetchInstance Override the instance fetcher (used in tests).
 */
export async function detectSac(
  contractId: string,
  fetchInstance?: InstanceFetcher,
  network?: Network,
): Promise<boolean> {
  if (KNOWN_SAC_IDS.has(contractId)) return true;

  const net = resolveNetwork(network);
  const key = cacheKey(net, contractId);

  const cached = cache.get(key);
  if (cached !== undefined) return cached;

  // If this contract recently failed repeatedly, respect the backoff cooldown:
  // do not query RPC on every batch; return false to keep ingest moving.
  const now = Date.now();
  const failRecord = failureBackoff.get(key);
  if (failRecord && now < failRecord.nextTryAt) {
    return false;
  }

  const fetcher = fetchInstance ?? ((id: string) => fetchInstanceVal(id, net));
  let res: InstanceFetchResult;
  try {
    res = await fetcher(contractId);
  } catch (err) {
    res = { status: "failed", error: err };
  }

  // Handle tagged union results
  if (res && typeof res === "object" && "status" in res) {
    if (res.status === "found") {
      failureBackoff.delete(key);
      const isSac = instanceValIsSac(res.val);
      cache.set(key, isSac);
      return isSac;
    }
    if (res.status === "no-instance") {
      failureBackoff.delete(key);
      // Clean "no": contract definitely has no instance entry, cannot be a SAC.
      cache.set(key, false);
      return false;
    }
    // res.status === "failed"
    recordFailure(key, now);
    return false;
  }

  // Handle null or undefined (unresolvable / temporary failure)
  if (res === null || res === undefined) {
    recordFailure(key, now);
    return false;
  }

  // Handle raw xdr.ScVal
  failureBackoff.delete(key);
  const isSac = instanceValIsSac(res);
  cache.set(key, isSac);
  return isSac;
}

/**
 * Resolve SAC status for many contracts at once, de-duplicating IDs so each
 * unique contract is looked up at most once. Returns a Map keyed by contract ID.
 */
export async function detectSacBatch(
  contractIds: Iterable<string>,
  fetchInstance?: InstanceFetcher,
  network?: Network,
): Promise<Map<string, boolean>> {
  const unique = [...new Set(contractIds)];
  const results = await Promise.all(
    unique.map(async (id) => [id, await detectSac(id, fetchInstance, network)] as const),
  );
  return new Map(results);
}

/**
 * Tag a batch of transfer-like records (anything carrying a `contractId` and a
 * mutable `isSac`) with their SAC status. Records are mutated in place and also
 * returned for convenience. One RPC lookup per unique, unknown contract.
 */
export async function tagSacTransfers<T extends { contractId: string; isSac?: boolean }>(
  records: T[],
  fetchInstance?: InstanceFetcher,
  network?: Network,
): Promise<T[]> {
  if (records.length === 0) return records;
  const byContract = await detectSacBatch(
    records.map((r) => r.contractId),
    fetchInstance,
    network,
  );
  for (const record of records) {
    record.isSac = byContract.get(record.contractId) ?? false;
  }
  return records;
}

/** Clear the in-memory SAC cache and failure backoff records. Intended for tests. */
export function _clearSacCache(): void {
  cache.clear();
  failureBackoff.clear();
}

/** Inspect the failure record for a contract. Intended for tests. */
export function _getSacFailureRecord(
  contractId: string,
  network?: Network,
): { attempts: number; nextTryAt: number } | undefined {
  const net = resolveNetwork(network);
  return failureBackoff.get(cacheKey(net, contractId));
}
