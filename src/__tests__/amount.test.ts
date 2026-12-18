import { toDisplayAmount, DEFAULT_TOKEN_DECIMALS, MAX_TOKEN_DECIMALS } from "../amount";
import { _resetMetrics, renderMetrics, displayAmountFailuresTotal } from "../metrics";

describe("toDisplayAmount", () => {
  beforeEach(() => {
    _resetMetrics();
  });

  it("uses a token's real decimals", () => {
    expect(toDisplayAmount("1000000", 6)).toBe("1.000000");
    expect(toDisplayAmount("1234567", 6)).toBe("1.234567");
  });

  it("preserves the historical 7-decimal output by default", () => {
    expect(toDisplayAmount("10000000")).toBe("1.0000000");
    expect(toDisplayAmount("1")).toBe("0.0000001");
    expect(toDisplayAmount("-10000000")).toBe("-1.0000000");
  });

  it("supports zero decimals", () => {
    expect(toDisplayAmount("42", 0)).toBe("42");
  });

  describe("malformed or non-integer amounts (#446)", () => {
    it.each([
      ["empty string", ""],
      ["non-numeric text", "abc"],
      ["fractional string", "1.5"],
      ["coerced object literal", "[object Object]"],
    ])("returns %s unchanged without throwing and does not display as zero", (_desc, badAmount) => {
      const res = toDisplayAmount(badAmount);
      expect(res).toBe(badAmount);
      expect(res).not.toBe("0.0000000");
      expect(res).not.toBe("0");
    });

    it("handles -0 gracefully as zero", () => {
      expect(toDisplayAmount("-0")).toBe("0.0000000");
      expect(toDisplayAmount("-0", 0)).toBe("0");
    });

    it("formats 39-digit amount and i128 boundaries without throwing", () => {
      const thirtyNineDigitAmount = "1" + "0".repeat(38);
      const minI128 = (-(2n ** 127n)).toString();
      const maxI128 = ((2n ** 127n) - 1n).toString();

      expect(thirtyNineDigitAmount).toHaveLength(39);
      expect(minI128).toHaveLength(40); // 39 digits plus negative sign

      expect(() => toDisplayAmount(thirtyNineDigitAmount)).not.toThrow();
      expect(() => toDisplayAmount(minI128)).not.toThrow();
      expect(() => toDisplayAmount(maxI128)).not.toThrow();

      const formatted39 = toDisplayAmount(thirtyNineDigitAmount, 7);
      expect(formatted39).toBe("10000000000000000000000000000000.0000000");

      const formattedMin = toDisplayAmount(minI128, 7);
      expect(formattedMin).toBe("-17014118346046923173168730371588.4105728");

      const formattedMax = toDisplayAmount(maxI128, 7);
      expect(formattedMax).toBe("17014118346046923173168730371588.4105727");
    });
  });

  describe("decimals bounds and extremes (#446)", () => {
    it.each([
      ["negative decimals", -1],
      ["fractional decimals", 1.5],
      ["NaN decimals", NaN],
      ["decimals above max (39)", 39],
      ["huge decimals (2000000000)", 2000000000],
    ])("falls back to default decimals for %s without throwing", (_desc, badDecimals) => {
      expect(() => toDisplayAmount("10000000", badDecimals)).not.toThrow();
      expect(toDisplayAmount("10000000", badDecimals)).toBe("1.0000000");
    });

    it("supports max valid decimals (38)", () => {
      expect(() => toDisplayAmount("10000000", MAX_TOKEN_DECIMALS)).not.toThrow();
      const res = toDisplayAmount("10000000", 38);
      expect(res).toBe("0." + "0".repeat(30) + "10000000");
    });
  });

  describe("telemetry and metrics exposition (#446)", () => {
    it("increments bad_amount and bad_decimals counters and exposes them in renderMetrics", async () => {
      toDisplayAmount("not_a_number");
      toDisplayAmount("10000000", 999);

      const metrics = await renderMetrics();
      expect(metrics).toContain("display_amount_failures_total");
      expect(metrics).toContain('display_amount_failures_total{reason="bad_amount"} 1');
      expect(metrics).toContain('display_amount_failures_total{reason="bad_decimals"} 1');
    });
  });
});
