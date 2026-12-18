/**
 * Tests for contract tombstones — liveness tracking + expiry detection (#444).
 *
 * Covers:
 * - Four separate outcomes: live, expired, not_found, failed
 * - Failed lookup counting and zero writes
 * - Restored contracts recorded with restoredLedger, preserving original rows
 * - Bounded worker pool concurrency
 * - Prometheus metrics exposition in renderMetrics()
 * - Eviction detection (seen live before -> not_found => tombstone)
 * - Mistyped contract warning once per process without tombstoning
 */

import { describe, it, expect, jest, beforeEach } from "@jest/globals";

// Mock Prisma client before importing tombstones
const createMany = jest.fn<
  (args: { data: unknown[]; skipDuplicates: boolean }) => Promise<{ count: number }>
>();
const updateMany = jest.fn<
  (args: { where: unknown; data: unknown }) => Promise<{ count: number }>
>();
jest.mock("../db", () => ({
  prisma: { contractTombstone: { createMany, updateMany } },
}));

import {
  isExpired,
  tombstoneFor,
  fetchLiveness,
  detectExpiredContracts,
  insertTombstones,
  restoreTombstonedContracts,
  tombstoneExpiredContracts,
  markContractSeenLive,
  _resetTombstoneStateForTests,
  type TtlFetcher,
  type ContractLiveness,
  type TombstoneRecord,
  type LivenessCheckResult,
} from "../indexer/tombstones";
import { renderMetrics, _resetMetrics } from "../metrics";

// ─── Fixture ──────────────────────────────────────────────────────────────────
const CURRENT_LEDGER = 1_000;

const TTL_FIXTURE: Record<string, number | null> = {
  CALIVE: 5_000,
  CEXPIRED: 999,
  CBORDER: 1_000,
  CUNKNOWN: null,
};

const fixtureFetcher: TtlFetcher = async (contractId) =>
  contractId in TTL_FIXTURE ? TTL_FIXTURE[contractId] : null;

beforeEach(() => {
  createMany.mockReset();
  updateMany.mockReset();
  updateMany.mockResolvedValue({ count: 0 });
  _resetTombstoneStateForTests();
  _resetMetrics();
});

describe("isExpired", () => {
  it("is false while the current ledger is before liveUntil", () => {
    expect(isExpired(5_000, 1_000)).toBe(false);
  });

  it("is false on the exact liveUntil ledger (live through that ledger)", () => {
    expect(isExpired(1_000, 1_000)).toBe(false);
  });

  it("is true once the current ledger passes liveUntil", () => {
    expect(isExpired(999, 1_000)).toBe(true);
  });

  it("never treats an unknown TTL as expired", () => {
    expect(isExpired(null, 1_000)).toBe(false);
  });
});

describe("tombstoneFor", () => {
  it("returns a tombstone for an expired contract", () => {
    const liveness: ContractLiveness = {
      contractId: "CEXPIRED",
      outcome: "expired",
      liveUntilLedger: 999,
    };
    expect(tombstoneFor(liveness, CURRENT_LEDGER)).toEqual({
      contractId: "CEXPIRED",
      liveUntilLedger: 999,
      detectedLedger: CURRENT_LEDGER,
    });
  });

  it("returns null for a live contract", () => {
    expect(
      tombstoneFor(
        { contractId: "CALIVE", outcome: "live", liveUntilLedger: 5_000 },
        CURRENT_LEDGER,
      ),
    ).toBeNull();
  });

  it("returns null when the TTL is unknown / not_found and never seen live", () => {
    expect(
      tombstoneFor(
        { contractId: "CUNKNOWN", outcome: "not_found", liveUntilLedger: null },
        CURRENT_LEDGER,
      ),
    ).toBeNull();
  });

  it("returns a tombstone for not_found when the contract was seen live before (evicted)", () => {
    markContractSeenLive("CEVICTED", 800, "testnet");
    const liveness: ContractLiveness = {
      contractId: "CEVICTED",
      outcome: "not_found",
      liveUntilLedger: null,
    };
    expect(tombstoneFor(liveness, CURRENT_LEDGER, "testnet")).toEqual({
      contractId: "CEVICTED",
      liveUntilLedger: 800,
      detectedLedger: CURRENT_LEDGER,
    });
  });

  it("returns null for a failed lookup", () => {
    expect(
      tombstoneFor(
        { contractId: "CFAILED", outcome: "failed", liveUntilLedger: null },
        CURRENT_LEDGER,
      ),
    ).toBeNull();
  });
});

describe("Four distinct lookup outcomes", () => {
  it("distinguishes live, expired, not_found, and failed outcomes", async () => {
    const fetcher: TtlFetcher = async (id) => {
      if (id === "C_LIVE") return { outcome: "live", liveUntilLedger: 2000 };
      if (id === "C_EXPIRED") return { outcome: "expired", liveUntilLedger: 500 };
      if (id === "C_NOT_FOUND") return { outcome: "not_found" };
      if (id === "C_FAILED") throw new Error("RPC timeout");
      return null;
    };

    const liveness = await fetchLiveness(
      ["C_LIVE", "C_EXPIRED", "C_NOT_FOUND", "C_FAILED"],
      fetcher,
      "testnet",
      CURRENT_LEDGER,
    );

    expect(liveness).toEqual([
      { contractId: "C_LIVE", outcome: "live", liveUntilLedger: 2000 },
      { contractId: "C_EXPIRED", outcome: "expired", liveUntilLedger: 500 },
      { contractId: "C_NOT_FOUND", outcome: "not_found", liveUntilLedger: null },
      { contractId: "C_FAILED", outcome: "failed", liveUntilLedger: null },
    ]);
  });

  it("counts failed lookups in metrics and writes nothing to the database", async () => {
    createMany.mockResolvedValue({ count: 0 });
    const throwingFetcher: TtlFetcher = async () => {
      throw new Error("RPC network failure");
    };

    const { tombstones, inserted } = await tombstoneExpiredContracts(
      ["C_BROKEN"],
      CURRENT_LEDGER,
      throwingFetcher,
      "testnet",
    );

    expect(tombstones).toEqual([]);
    expect(inserted).toBe(0);
    expect(createMany).not.toHaveBeenCalled();

    const metricsText = await renderMetrics();
    expect(metricsText).toContain('tombstone_checks_total{network="testnet",outcome="failed"} 1');
  });
});

describe("fetchLiveness", () => {
  it("resolves liveness via the injected fetcher", async () => {
    const liveness = await fetchLiveness(["CALIVE", "CEXPIRED"], fixtureFetcher);
    expect(liveness).toEqual([
      { contractId: "CALIVE", outcome: "live", liveUntilLedger: 5_000 },
      { contractId: "CEXPIRED", outcome: "live", liveUntilLedger: 999 },
    ]);
  });

  it("de-duplicates contract IDs so each is fetched once", async () => {
    const fetcher = jest.fn<TtlFetcher>(async () => 5_000);
    await fetchLiveness(["CA", "CA", "CB"], fetcher);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("limits lookups in flight to the configured concurrency", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const concurrencyLimit = 3;

    const slowFetcher: TtlFetcher = async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 15));
      inFlight--;
      return { outcome: "live", liveUntilLedger: 5000 };
    };

    const contracts = ["C1", "C2", "C3", "C4", "C5", "C6", "C7", "C8"];
    await fetchLiveness(contracts, slowFetcher, "testnet", CURRENT_LEDGER, concurrencyLimit);

    expect(maxInFlight).toBeLessThanOrEqual(concurrencyLimit);
    expect(maxInFlight).toBeGreaterThan(1);
  });
});

describe("detectExpiredContracts", () => {
  it("emits tombstones only for contracts past their liveUntil", async () => {
    const tombstones = await detectExpiredContracts(
      ["CALIVE", "CEXPIRED", "CBORDER", "CUNKNOWN"],
      CURRENT_LEDGER,
      fixtureFetcher,
    );

    expect(tombstones).toEqual([
      { contractId: "CEXPIRED", liveUntilLedger: 999, detectedLedger: CURRENT_LEDGER },
    ]);
  });

  it("returns an empty array when every contract is still live", async () => {
    const tombstones = await detectExpiredContracts(
      ["CALIVE", "CBORDER"],
      CURRENT_LEDGER,
      fixtureFetcher,
    );
    expect(tombstones).toEqual([]);
  });
});

describe("insertTombstones", () => {
  it("inserts on expiry detection, idempotently by contractId", async () => {
    createMany.mockResolvedValue({ count: 1 });

    const records: TombstoneRecord[] = [
      { contractId: "CEXPIRED", liveUntilLedger: 999, detectedLedger: CURRENT_LEDGER },
    ];
    const inserted = await insertTombstones(records);

    expect(inserted).toBe(1);
    expect(createMany).toHaveBeenCalledWith({
      data: [{ ...records[0], network: "testnet" }],
      skipDuplicates: true,
    });
  });

  it("skips the DB entirely for an empty batch", async () => {
    const inserted = await insertTombstones([]);
    expect(inserted).toBe(0);
    expect(createMany).not.toHaveBeenCalled();
  });
});

describe("Restoration of live contracts", () => {
  it("marks a previously tombstoned contract as restored without deleting the row", async () => {
    updateMany.mockResolvedValue({ count: 1 });

    const count = await restoreTombstonedContracts(["CRESTORED"], CURRENT_LEDGER, "testnet");

    expect(count).toBe(1);
    expect(updateMany).toHaveBeenCalledWith({
      where: {
        network: "testnet",
        contractId: { in: ["CRESTORED"] },
        restoredLedger: null,
      },
      data: {
        restoredLedger: CURRENT_LEDGER,
      },
    });
  });

  it("updates restoredLedger when a live contract is detected during tombstoneExpiredContracts", async () => {
    createMany.mockResolvedValue({ count: 0 });
    updateMany.mockResolvedValue({ count: 1 });

    const fetcher: TtlFetcher = async () => ({ outcome: "live", liveUntilLedger: 9999 });

    const { restored } = await tombstoneExpiredContracts(
      ["CALIVE_AGAIN"],
      CURRENT_LEDGER,
      fetcher,
      "testnet",
    );

    expect(restored).toBe(1);
    expect(updateMany).toHaveBeenCalledTimes(1);
  });
});

describe("tombstoneExpiredContracts", () => {
  it("detects expiry and persists exactly the expired contracts", async () => {
    createMany.mockResolvedValue({ count: 1 });

    const { tombstones, inserted } = await tombstoneExpiredContracts(
      ["CALIVE", "CEXPIRED", "CUNKNOWN"],
      CURRENT_LEDGER,
      fixtureFetcher,
    );

    expect(tombstones).toEqual([
      { contractId: "CEXPIRED", liveUntilLedger: 999, detectedLedger: CURRENT_LEDGER },
    ]);
    expect(inserted).toBe(1);
    expect(createMany).toHaveBeenCalledWith({
      data: [
        {
          contractId: "CEXPIRED",
          liveUntilLedger: 999,
          detectedLedger: CURRENT_LEDGER,
          network: "testnet",
        },
      ],
      skipDuplicates: true,
    });
  });

  it("writes nothing when no contract has expired", async () => {
    const { tombstones, inserted } = await tombstoneExpiredContracts(
      ["CALIVE", "CBORDER"],
      CURRENT_LEDGER,
      fixtureFetcher,
    );

    expect(tombstones).toEqual([]);
    expect(inserted).toBe(0);
    expect(createMany).not.toHaveBeenCalled();
  });
});

describe("network scoping", () => {
  it("stamps the tombstone with the network it was detected on", async () => {
    createMany.mockResolvedValue({ count: 1 });

    await tombstoneExpiredContracts(
      ["CEXPIRED"],
      CURRENT_LEDGER,
      fixtureFetcher,
      "mainnet",
    );

    const [args] = createMany.mock.calls[0] as [{ data: Array<{ network: string }> }];
    expect(args.data[0].network).toBe("mainnet");
  });

  it("asks the TTL fetcher for the same network it will tag the row with", async () => {
    createMany.mockResolvedValue({ count: 0 });
    const seen: Array<string | undefined> = [];
    const spy: TtlFetcher = async (_id, network) => {
      seen.push(network);
      return null;
    };

    await tombstoneExpiredContracts(["CANY"], CURRENT_LEDGER, spy, "mainnet");

    expect(seen).toEqual(["mainnet"]);
  });
});

describe("Prometheus Telemetry", () => {
  it("records tombstone_checks_total with bounded labels in renderMetrics()", async () => {
    const fetcher: TtlFetcher = async (id) => {
      if (id === "CLIVE") return { outcome: "live", liveUntilLedger: 5000 };
      if (id === "CEXP") return { outcome: "expired", liveUntilLedger: 200 };
      if (id === "CNOT") return { outcome: "not_found" };
      throw new Error("fail");
    };

    await fetchLiveness(["CLIVE", "CEXP", "CNOT", "CFAIL"], fetcher, "testnet", CURRENT_LEDGER);

    const metrics = await renderMetrics();
    expect(metrics).toContain('tombstone_checks_total{network="testnet",outcome="live"} 1');
    expect(metrics).toContain('tombstone_checks_total{network="testnet",outcome="expired"} 1');
    expect(metrics).toContain('tombstone_checks_total{network="testnet",outcome="not_found"} 1');
    expect(metrics).toContain('tombstone_checks_total{network="testnet",outcome="failed"} 1');
    // Ensure no dynamic contract ID leaked into metric labels
    expect(metrics).not.toContain("CLIVE");
    expect(metrics).not.toContain("CEXP");
  });
});

describe("Warning on unknown contracts", () => {
  it("logs a warning once per process for not_found contracts never seen live", async () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const missingFetcher: TtlFetcher = async () => ({ outcome: "not_found" });

    // Check twice
    await fetchLiveness(["CMISTYPED"], missingFetcher, "testnet", CURRENT_LEDGER);
    await fetchLiveness(["CMISTYPED"], missingFetcher, "testnet", CURRENT_LEDGER);

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("CMISTYPED not found and was never seen live"),
    );
    warnSpy.mockRestore();
  });
});
