import { describe, it, expect } from "@jest/globals";
import { parseSeedArgs, computeDateShiftMs } from "../seed";

describe("seed argument parser", () => {
  it("defaults to testnet with no flags and no env", () => {
    const args = parseSeedArgs([], {});
    expect(args.network).toBe("testnet");
    expect(args.freshDates).toBe(false);
    expect(args.reset).toBe(false);
  });

  it("reads STELLAR_NETWORK env var as fallback", () => {
    const args = parseSeedArgs([], { STELLAR_NETWORK: "mainnet" });
    expect(args.network).toBe("mainnet");
  });

  it("handles --network=mainnet spelling", () => {
    const args = parseSeedArgs(["--network=mainnet"], {});
    expect(args.network).toBe("mainnet");
  });

  it("handles --network mainnet spelling", () => {
    const args = parseSeedArgs(["--network", "mainnet"], {});
    expect(args.network).toBe("mainnet");
  });

  it("throws on unknown network value", () => {
    expect(() => parseSeedArgs(["--network", "fakenet"], {})).toThrow(
      'Invalid network: "fakenet". Valid values: testnet, mainnet.'
    );
    expect(() => parseSeedArgs(["--network=staging"], {})).toThrow(
      'Invalid network: "staging". Valid values: testnet, mainnet.'
    );
  });

  it("parses --fresh-dates flag", () => {
    const args = parseSeedArgs(["--fresh-dates"], {});
    expect(args.freshDates).toBe(true);
    expect(args.reset).toBe(false);
  });

  it("parses --reset flag", () => {
    const args = parseSeedArgs(["--reset"], {});
    expect(args.reset).toBe(true);
    expect(args.freshDates).toBe(false);
  });

  it("parses combined flags in any order", () => {
    const args = parseSeedArgs(["--reset", "--network", "mainnet", "--fresh-dates"], {});
    expect(args.network).toBe("mainnet");
    expect(args.reset).toBe(true);
    expect(args.freshDates).toBe(true);
  });

  it("computes positive date shift when shifting 2025 dates to now", () => {
    const shift = computeDateShiftMs();
    expect(shift).toBeGreaterThan(0);
  });
});
