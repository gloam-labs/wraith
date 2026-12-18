/**
 * Validation and parsing for comma-separated contract ID environment variables.
 *
 * Contract IDs sent to Soroban RPC must be valid StrKey contract addresses
 * (`C...`). An invalid entry (such as a truncated ID, a G... account address,
 * or stray quotes) causes Soroban RPC to reject the entire filter batch with an
 * error, stalling indexer progress for all contracts.
 *
 * This module trims, deduplicates, and validates each entry against
 * `StrKey.isValidContract`. Invalid entries are dropped and logged with a
 * warning naming the variable and the bad text, at most once per variable per
 * process.
 */

import { StrKey } from "@stellar/stellar-sdk";

// Track warned variable + invalid ID pairs to log at most once per process.
const warnedContractIds = new Set<string>();

/**
 * Test-only: reset warned contract ID set between test cases.
 */
export function _resetWarnedContractIds(): void {
  warnedContractIds.clear();
}

/**
 * Parse a comma-separated list of contract IDs, trimming whitespace, dropping
 * empty entries, deduplicating valid IDs, and dropping invalid IDs with a
 * warning.
 *
 * @param raw Comma-separated string from the environment.
 * @param variableName Name of the environment variable (for log attribution).
 * @returns Array of deduplicated, valid StrKey contract IDs.
 */
export function parseContractList(
  raw: string | undefined,
  variableName: string,
): string[] {
  if (!raw || !raw.trim()) {
    return [];
  }

  const validIds: string[] = [];
  const seenValid = new Set<string>();

  for (const entry of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
    if (StrKey.isValidContract(entry)) {
      if (!seenValid.has(entry)) {
        seenValid.add(entry);
        validIds.push(entry);
      }
    } else {
      const warnKey = `${variableName}:${entry}`;
      if (!warnedContractIds.has(warnKey)) {
        warnedContractIds.add(warnKey);
        console.warn(
          `ignoring "${entry}" in ${variableName}: not a valid contract address`,
        );
      }
    }
  }

  return validIds;
}
