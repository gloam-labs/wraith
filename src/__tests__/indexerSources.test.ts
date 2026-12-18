jest.mock("../rpc", () => ({
  getLatestLedger: jest.fn(),
  fetchEventsSafe: jest.fn(),
}));

import {
  createSourceSwitcherWithConfig,
  FAILURE_THRESHOLD,
  PRIMARY_COOLDOWN_MS,
} from "../indexer/sources";
import { getLatestLedger, fetchEventsSafe } from "../rpc";
import { renderMetrics, _resetMetrics } from "../metrics";

const mockGetLatestLedger = getLatestLedger as jest.MockedFunction<typeof getLatestLedger>;
const mockFetchEventsSafe = fetchEventsSafe as jest.MockedFunction<typeof fetchEventsSafe>;

function createMockHorizonFetch(ledgerSeq = 123) {
  return jest.fn().mockImplementation(async (url: string) => {
    if (url.includes("/events")) {
      return {
        ok: true,
        json: async () => ({
          records: [
            {
              id: "evt-1",
              ledger: ledgerSeq - 1,
              ledgerCloseTime: "2025-01-01T00:00:00Z",
              contractId: "C123",
              txHash: "tx-1",
              topic: [],
              value: {},
            },
          ],
        }),
      };
    }
    // latest ledger endpoint (_embedded.records)
    return {
      ok: true,
      json: async () => ({
        _embedded: { records: [{ sequence: ledgerSeq }] },
      }),
    };
  });
}

describe("Indexer source switcher (#369)", () => {
  beforeEach(() => {
    mockGetLatestLedger.mockReset();
    mockFetchEventsSafe.mockReset();
    _resetMetrics();
  });

  it("exports FAILURE_THRESHOLD and PRIMARY_COOLDOWN_MS as constants", () => {
    expect(FAILURE_THRESHOLD).toBe(3);
    expect(PRIMARY_COOLDOWN_MS).toBe(60_000);
  });

  it("makes one tip read and one event fetch on a healthy poll cycle without health probes", async () => {
    mockGetLatestLedger.mockResolvedValue(100);
    mockFetchEventsSafe.mockResolvedValue({
      events: [{ contractId: "C123" } as never],
      highestLedger: 100,
    });

    const fetchImpl = createMockHorizonFetch();
    const switcher = createSourceSwitcherWithConfig({
      horizonUrl: "https://horizon.example",
      fetchImpl: fetchImpl as never,
      network: "testnet",
    });

    const tip = await switcher.getLatestLedger();
    const events = await switcher.fetchEvents(90, 100, ["C123"]);

    expect(tip).toBe(100);
    expect(events.highestLedger).toBe(100);

    // Exactly 1 tip read and 1 event fetch against RPC, 0 probes
    expect(mockGetLatestLedger).toHaveBeenCalledTimes(1);
    expect(mockFetchEventsSafe).toHaveBeenCalledTimes(1);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await switcher.getActiveSourceName()).toBe("rpc");
  });

  it("does not switch on a single failed call, but switches after N consecutive failures", async () => {
    mockGetLatestLedger.mockRejectedValue(new Error("RPC timeout"));

    const fetchImpl = createMockHorizonFetch(123);
    const switcher = createSourceSwitcherWithConfig({
      horizonUrl: "https://horizon.example",
      fetchImpl: fetchImpl as never,
      network: "testnet",
      failureThreshold: 3,
    });

    // 1st failure: stays on RPC, throws
    await expect(switcher.getLatestLedger()).rejects.toThrow("RPC timeout");
    expect(await switcher.getActiveSourceName()).toBe("rpc");
    expect(fetchImpl).not.toHaveBeenCalled();

    // 2nd failure: stays on RPC, throws
    await expect(switcher.getLatestLedger()).rejects.toThrow("RPC timeout");
    expect(await switcher.getActiveSourceName()).toBe("rpc");
    expect(fetchImpl).not.toHaveBeenCalled();

    // 3rd failure: reaches N=3, switches to Horizon fallback and answers
    const ledger = await switcher.getLatestLedger();
    expect(ledger).toBe(123);
    expect(await switcher.getActiveSourceName()).toBe("horizon");
    expect(fetchImpl).toHaveBeenCalled();
  });

  it("resets failure counter when a call succeeds before reaching threshold", async () => {
    mockGetLatestLedger
      .mockRejectedValueOnce(new Error("Transient RPC 1"))
      .mockRejectedValueOnce(new Error("Transient RPC 2"))
      .mockResolvedValueOnce(150); // 3rd call succeeds!

    const fetchImpl = createMockHorizonFetch(123);
    const switcher = createSourceSwitcherWithConfig({
      horizonUrl: "https://horizon.example",
      fetchImpl: fetchImpl as never,
      network: "testnet",
      failureThreshold: 3,
    });

    await expect(switcher.getLatestLedger()).rejects.toThrow("Transient RPC 1");
    await expect(switcher.getLatestLedger()).rejects.toThrow("Transient RPC 2");
    const tip = await switcher.getLatestLedger();
    expect(tip).toBe(150);
    expect(await switcher.getActiveSourceName()).toBe("rpc");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("tries the first source again after cooldown and switches back when it answers", async () => {
    mockGetLatestLedger.mockRejectedValue(new Error("RPC down"));

    const fetchImpl = createMockHorizonFetch(123);
    const switcher = createSourceSwitcherWithConfig({
      horizonUrl: "https://horizon.example",
      fetchImpl: fetchImpl as never,
      network: "testnet",
      failureThreshold: 2,
      primaryCooldownMs: 50,
    });

    // Cause 2 failures to switch to Horizon
    await expect(switcher.getLatestLedger()).rejects.toThrow("RPC down");
    const fbLedger = await switcher.getLatestLedger();
    expect(fbLedger).toBe(123);
    expect(await switcher.getActiveSourceName()).toBe("horizon");

    // During cooldown, continues on Horizon
    const stillFbLedger = await switcher.getLatestLedger();
    expect(stillFbLedger).toBe(123);
    expect(await switcher.getActiveSourceName()).toBe("horizon");

    // Wait for cooldown to elapse
    await new Promise((resolve) => setTimeout(resolve, 60));

    // RPC recovers
    mockGetLatestLedger.mockResolvedValue(200);

    // Next call attempts RPC, succeeds, and switches active source back
    const recoveredLedger = await switcher.getLatestLedger();
    expect(recoveredLedger).toBe(200);
    expect(await switcher.getActiveSourceName()).toBe("rpc");
  });

  it("exports indexer_active_source in renderMetrics with correct values before and after switch", async () => {
    mockGetLatestLedger.mockRejectedValue(new Error("RPC dead"));

    const fetchImpl = createMockHorizonFetch(500);
    const switcher = createSourceSwitcherWithConfig({
      horizonUrl: "https://horizon.example",
      fetchImpl: fetchImpl as never,
      network: "testnet",
      failureThreshold: 1,
    });

    // Before switch
    const initialMetrics = await renderMetrics();
    expect(initialMetrics).toContain('indexer_active_source{network="testnet",source="rpc"} 1');
    expect(initialMetrics).toContain('indexer_active_source{network="testnet",source="horizon"} 0');

    // Switch after 1 failure
    const ledger = await switcher.getLatestLedger();
    expect(ledger).toBe(500);
    expect(await switcher.getActiveSourceName()).toBe("horizon");

    // After switch
    const switchedMetrics = await renderMetrics();
    expect(switchedMetrics).toContain('indexer_active_source{network="testnet",source="rpc"} 0');
    expect(switchedMetrics).toContain('indexer_active_source{network="testnet",source="horizon"} 1');
  });

  it("does not share state between switchers for different networks", async () => {
    mockGetLatestLedger.mockImplementation(async (network?: string) => {
      if (network === "testnet") throw new Error("Testnet RPC down");
      return 999; // mainnet works
    });

    const fetchImpl = createMockHorizonFetch(777);
    const testnetSwitcher = createSourceSwitcherWithConfig({
      horizonUrl: "https://horizon.testnet",
      fetchImpl: fetchImpl as never,
      network: "testnet",
      failureThreshold: 1,
    });

    const mainnetSwitcher = createSourceSwitcherWithConfig({
      horizonUrl: "https://horizon.mainnet",
      fetchImpl: fetchImpl as never,
      network: "mainnet",
      failureThreshold: 1,
    });

    // Testnet fails over to Horizon
    const testnetLedger = await testnetSwitcher.getLatestLedger();
    expect(testnetLedger).toBe(777);
    expect(await testnetSwitcher.getActiveSourceName()).toBe("horizon");

    // Mainnet remains on RPC
    const mainnetLedger = await mainnetSwitcher.getLatestLedger();
    expect(mainnetLedger).toBe(999);
    expect(await mainnetSwitcher.getActiveSourceName()).toBe("rpc");

    // Metrics reflect isolated network state
    const metrics = await renderMetrics();
    expect(metrics).toContain('indexer_active_source{network="testnet",source="rpc"} 0');
    expect(metrics).toContain('indexer_active_source{network="testnet",source="horizon"} 1');
    expect(metrics).toContain('indexer_active_source{network="mainnet",source="rpc"} 1');
    expect(metrics).toContain('indexer_active_source{network="mainnet",source="horizon"} 0');
  });
});
