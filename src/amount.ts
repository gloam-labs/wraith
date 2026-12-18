import { recordDisplayAmountFailure } from "./metrics";

/**
 * Note: Naira / NGN amount validation and webhook scale cross-checks live in
 * `src/linq/webhook.ts` (isPlausibleNgn, crossCheckAmountNgn).
 */

export const DEFAULT_TOKEN_DECIMALS = 7;

/**
 * A token amount is an i128 (at most 39 digits), so decimals above 38 cannot
 * represent a legitimate setting and would cause exponential string allocation.
 */
export const MAX_TOKEN_DECIMALS = 38;

const INTEGER_AMOUNT_RE = /^-?\d+$/;

export function toDisplayAmount(
  amount: string,
  decimals: number = DEFAULT_TOKEN_DECIMALS,
): string {
  let normalizedDecimals = DEFAULT_TOKEN_DECIMALS;
  if (
    Number.isInteger(decimals) &&
    decimals >= 0 &&
    decimals <= MAX_TOKEN_DECIMALS
  ) {
    normalizedDecimals = decimals;
  } else {
    recordDisplayAmountFailure("bad_decimals");
  }

  if (typeof amount !== "string" || !INTEGER_AMOUNT_RE.test(amount)) {
    recordDisplayAmountFailure("bad_amount");
    return typeof amount === "string" ? amount : String(amount ?? "");
  }

  let raw: bigint;
  try {
    raw = BigInt(amount);
  } catch {
    recordDisplayAmountFailure("bad_amount");
    return amount;
  }

  const scale = 10n ** BigInt(normalizedDecimals);
  const abs = raw < 0n ? -raw : raw;
  const integer = abs / scale;
  const remainder = abs % scale;
  const sign = raw < 0n ? "-" : "";

  if (normalizedDecimals === 0) return `${sign}${integer}`;

  return `${sign}${integer}.${String(remainder).padStart(normalizedDecimals, "0")}`;
}
