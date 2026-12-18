/**
 * Indexer start ledger determination, look-back clamp, and gap metrics (#372).
 *
 * Acceptance criteria:
 *  - With START_LEDGER set and a later cursor saved, the loop resumes from the cursor (no rewind).
 *  - The start decision is a pure function with tests for:
 *      - fresh start (no env, no cursor -> tip - TIP_LAG)
 *      - env only (START_LEDGER -> envStart)
 *      - cursor only (DB cursor -> savedCursor)
 *      - both (later of cursor and envStart wins)
 *      - cursor too old (clamped forward, gap counted and range recorded)
 *  - When clamped, records `ledgers_gap_total{network}` and logs structured range.
 *  - Look-back limit is configurable per network with fallback to shared var and default.
 */

import {
  determineStartLedger,
  resolveRpcMaxLookback,
  DEFAULT_RPC_MAX_LOOKBACK_LEDGERS,
  RPC_MAX_LOOKBACK_LEDGERS,
} from "../indexer";
import { ledgersGapTotal, recordLedgersGap } from "../metrics";

describe("determineStartLedger (pure decision function)", () => {
  const tip = 200_000;
  const lookback = 50_000;
  // minSafeLedger = tip - lookback = 150_000

  it("handles fresh start by starting near the tip with zero gap", () => {
    const decision = determineStartLedger({
      tip,
      envStart: null,
      savedCursor: null,
      lookback,
      tipLag: 2,
    });

    expect(decision.startLedger).toBe(199_998);
    expect(decision.gap).toBe(0);
    expect(decision.skippedRange).toBeUndefined();
    expect(decision.reason).toBe("fresh_start");
  });

  it("handles env only when no DB cursor is saved", () => {
    const decision = determineStartLedger({
      tip,
      envStart: 180_000,
      savedCursor: null,
      lookback,
    });

    expect(decision.startLedger).toBe(180_000);
    expect(decision.gap).toBe(0);
    expect(decision.skippedRange).toBeUndefined();
    expect(decision.reason).toBe("env_only");
  });

  it("handles DB cursor only when no START_LEDGER is set in env", () => {
    const decision = determineStartLedger({
      tip,
      envStart: null,
      savedCursor: 175_000,
      lookback,
    });

    expect(decision.startLedger).toBe(175_000);
    expect(decision.gap).toBe(0);
    expect(decision.skippedRange).toBeUndefined();
    expect(decision.reason).toBe("cursor_only");
  });

  it("resumes from the saved cursor when cursor is further ahead than START_LEDGER (prevents rewind)", () => {
    // START_LEDGER was set once at 160_000; DB cursor has advanced to 190_000.
    // A service restart must NOT rewind to 160_000.
    const decision = determineStartLedger({
      tip,
      envStart: 160_000,
      savedCursor: 190_000,
      lookback,
    });

    expect(decision.startLedger).toBe(190_000);
    expect(decision.gap).toBe(0);
    expect(decision.skippedRange).toBeUndefined();
    expect(decision.reason).toBe("both");
  });

  it("honors START_LEDGER when operator intentionally sets it ahead of the saved cursor", () => {
    // Operator fast-forwards indexer start to 195_000 when DB cursor is at 170_000.
    const decision = determineStartLedger({
      tip,
      envStart: 195_000,
      savedCursor: 170_000,
      lookback,
    });

    expect(decision.startLedger).toBe(195_000);
    expect(decision.gap).toBe(0);
    expect(decision.skippedRange).toBeUndefined();
    expect(decision.reason).toBe("both");
  });

  it("clamps forward and records skipped gap when cursor is older than lookback", () => {
    // tip = 200_000, lookback = 50_000 => minSafeLedger = 150_000
    // savedCursor is 120_000 (30_000 ledgers behind safe retention)
    const decision = determineStartLedger({
      tip,
      envStart: null,
      savedCursor: 120_000,
      lookback,
    });

    expect(decision.startLedger).toBe(150_000);
    expect(decision.gap).toBe(30_000);
    expect(decision.skippedRange).toEqual({
      from: 120_000,
      to: 149_999,
    });
    expect(decision.reason).toBe("cursor_only");
  });

  it("clamps forward and records skipped gap when both env and cursor are too old", () => {
    // envStart = 100_000, savedCursor = 110_000; target is 110_000 < minSafeLedger (150_000)
    const decision = determineStartLedger({
      tip,
      envStart: 100_000,
      savedCursor: 110_000,
      lookback,
    });

    expect(decision.startLedger).toBe(150_000);
    expect(decision.gap).toBe(40_000);
    expect(decision.skippedRange).toEqual({
      from: 110_000,
      to: 149_999,
    });
    expect(decision.reason).toBe("both");
  });
});

describe("resolveRpcMaxLookback", () => {
  it("defaults to 100_000 when no environment variables are set", () => {
    expect(DEFAULT_RPC_MAX_LOOKBACK_LEDGERS).toBe(100_000);
    expect(RPC_MAX_LOOKBACK_LEDGERS).toBe(100_000);
    expect(resolveRpcMaxLookback("testnet", {})).toBe(100_000);
    expect(resolveRpcMaxLookback("mainnet", {})).toBe(100_000);
    expect(resolveRpcMaxLookback(undefined, {})).toBe(100_000);
  });

  it("reads shared RPC_MAX_LOOKBACK_LEDGERS when network-specific var is unset", () => {
    const env = { RPC_MAX_LOOKBACK_LEDGERS: "75000" };
    expect(resolveRpcMaxLookback("testnet", env)).toBe(75_000);
    expect(resolveRpcMaxLookback("mainnet", env)).toBe(75_000);
    expect(resolveRpcMaxLookback(undefined, env)).toBe(75_000);
  });

  it("prioritizes network-specific lookback over shared lookback", () => {
    const env = {
      RPC_MAX_LOOKBACK_LEDGERS: "80000",
      RPC_MAX_LOOKBACK_LEDGERS_TESTNET: "120000",
      RPC_MAX_LOOKBACK_LEDGERS_MAINNET: "60000",
    };
    expect(resolveRpcMaxLookback("testnet", env)).toBe(120_000);
    expect(resolveRpcMaxLookback("mainnet", env)).toBe(60_000);
  });

  it("falls back to shared var if network-specific var is blank", () => {
    const env = {
      RPC_MAX_LOOKBACK_LEDGERS: "90000",
      RPC_MAX_LOOKBACK_LEDGERS_TESTNET: "",
    };
    expect(resolveRpcMaxLookback("testnet", env)).toBe(90_000);
  });

  it("rejects non-numeric lookback values and falls back to default safely", () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const env = {
      RPC_MAX_LOOKBACK_LEDGERS_TESTNET: "invalid_not_a_number",
    };
    expect(resolveRpcMaxLookback("testnet", env)).toBe(100_000);
    warnSpy.mockRestore();
  });
});

describe("ledgers_gap_total metric", () => {
  it("increments ledgers_gap_total by the skipped count", async () => {
    const before = (await ledgersGapTotal.get()).values.find(
      (v) => v.labels.network === "testnet"
    )?.value ?? 0;

    recordLedgersGap("testnet", 1250);

    const after = (await ledgersGapTotal.get()).values.find(
      (v) => v.labels.network === "testnet"
    )?.value ?? 0;

    expect(after - before).toBe(1250);
  });

  it("does not increment on zero gap", async () => {
    const before = (await ledgersGapTotal.get()).values.find(
      (v) => v.labels.network === "mainnet"
    )?.value ?? 0;

    recordLedgersGap("mainnet", 0);

    const after = (await ledgersGapTotal.get()).values.find(
      (v) => v.labels.network === "mainnet"
    )?.value ?? 0;

    expect(after).toBe(before);
  });
});
