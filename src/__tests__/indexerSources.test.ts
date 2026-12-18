jest.mock("../rpc", () => ({
  getLatestLedger: jest.fn(),
  fetchEventsSafe: jest.fn(),
}));

import { createSourceSwitcherWithConfig } from "../indexer/sources";
import { getLatestLedger, fetchEventsSafe, type RawEvent } from "../rpc";
import { parseEvents } from "../decoder";
import { createLoopState } from "../indexer";
import { xdr } from "@stellar/stellar-sdk";
import fixtures from "./fixtures/events.json";

const mockGetLatestLedger = getLatestLedger as jest.MockedFunction<typeof getLatestLedger>;
const mockFetchEventsSafe = fetchEventsSafe as jest.MockedFunction<typeof fetchEventsSafe>;

describe("Indexer source switcher", () => {
  beforeEach(() => {
    mockGetLatestLedger.mockReset();
    mockFetchEventsSafe.mockReset();
  });

  it("falls back to Horizon when RPC is unhealthy", async () => {
    mockGetLatestLedger.mockRejectedValue(new Error("rpc down"));

    const fetchImpl = jest.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ _embedded: { records: [{ sequence: 123 }] } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          records: [
            {
              id: "evt-1",
              ledger: 122,
              ledgerCloseTime: "2025-01-01T00:00:00Z",
              contractId: "C123",
              txHash: "tx-1",
              topic: [],
              value: xdr.ScVal.scvVoid().toXDR("base64"),
            },
          ],
        }),
      });

    const switcher = createSourceSwitcherWithConfig({
      horizonUrl: "https://horizon.example",
      fetchImpl: fetchImpl as never,
    });
    const result = await switcher.fetchEvents(120, 123, ["C123"], 50);

    expect(result.highestLedger).toBe(122);
    expect(result.events).toHaveLength(1);
    expect(result.events[0].contractId).toBe("C123");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(mockFetchEventsSafe).not.toHaveBeenCalled();
  });

  it("decodes real base64 XDR events so they produce the identical TransferRecord as RPC through parseEvents (#368)", async () => {
    mockGetLatestLedger.mockRejectedValue(new Error("rpc down"));

    const horizonTransferPayload = {
      id: "0000000000000000001-00001",
      ledger: 100,
      ledger_close_time: "2025-01-01T00:00:00.000Z",
      contract_id: fixtures.contractId,
      tx_hash: "tx-hash-1",
      topic: fixtures.transfer.topic,
      value: fixtures.transfer.value,
    };

    const fetchImpl = jest.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ _embedded: { records: [{ sequence: 100 }] } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          records: [horizonTransferPayload],
        }),
      });

    const switcher = createSourceSwitcherWithConfig({
      horizonUrl: "https://horizon.example",
      fetchImpl: fetchImpl as never,
    });

    const result = await switcher.fetchEvents(100, 100, [fixtures.contractId], 10);
    expect(result.events).toHaveLength(1);

    // Now push the horizon event through parseEvents
    const horizonParsed = parseEvents(result.events, "testnet");

    // Push the RPC-equivalent event through parseEvents
    const rpcEvent: RawEvent = {
      id: "0000000000000000001-00001",
      type: "contract",
      ledger: 100,
      ledgerClosedAt: "2025-01-01T00:00:00.000Z",
      contractId: fixtures.contractId,
      txHash: "tx-hash-1",
      topic: fixtures.transfer.topic.map((t) => xdr.ScVal.fromXDR(t, "base64")),
      value: xdr.ScVal.fromXDR(fixtures.transfer.value, "base64"),
    };
    const rpcParsed = parseEvents([rpcEvent], "testnet");

    expect(horizonParsed).toHaveLength(1);
    expect(horizonParsed).toEqual(rpcParsed);
  });

  it("accepts topic and value that are already xdr.ScVal objects (#368)", async () => {
    mockGetLatestLedger.mockRejectedValue(new Error("rpc down"));

    const preDecodedScVal = xdr.ScVal.scvU32(42);
    const horizonPayload = {
      id: "evt-scval-1",
      ledger: 105,
      ledger_close_time: "2025-01-01T00:00:00.000Z",
      contract_id: "C123",
      tx_hash: "tx-scval-1",
      topic: [preDecodedScVal],
      value: preDecodedScVal,
    };

    const fetchImpl = jest.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ _embedded: { records: [{ sequence: 105 }] } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          records: [horizonPayload],
        }),
      });

    const switcher = createSourceSwitcherWithConfig({
      horizonUrl: "https://horizon.example",
      fetchImpl: fetchImpl as never,
    });

    const result = await switcher.fetchEvents(100, 105, ["C123"], 10);
    expect(result.events).toHaveLength(1);
    expect(result.events[0].topic[0]).toBe(preDecodedScVal);
    expect(result.events[0].value).toBe(preDecodedScVal);
    expect(result.highestLedger).toBe(105);
  });

  it("drops records with invalid XDR, missing ledger, or missing close time without inventing stubs (#368)", async () => {
    mockGetLatestLedger.mockRejectedValue(new Error("rpc down"));

    const records = [
      // 1. Invalid base64 in value
      {
        id: "evt-bad-val",
        ledger: 101,
        ledger_close_time: "2025-01-01T00:00:00Z",
        contract_id: "C123",
        topic: [],
        value: "not-valid-base64-xdr!@#$",
      },
      // 2. Missing ledger (must not invent 0)
      {
        id: "evt-no-ledger",
        ledger_close_time: "2025-01-01T00:00:00Z",
        contract_id: "C123",
        topic: [],
        value: xdr.ScVal.scvVoid().toXDR("base64"),
      },
      // 3. Missing close time (must not invent new Date())
      {
        id: "evt-no-close-time",
        ledger: 102,
        contract_id: "C123",
        topic: [],
        value: xdr.ScVal.scvVoid().toXDR("base64"),
      },
      // 4. Valid record at ledger 100
      {
        id: "evt-valid-1",
        ledger: 100,
        ledger_close_time: "2025-01-01T00:00:00Z",
        contract_id: "C123",
        topic: [],
        value: xdr.ScVal.scvVoid().toXDR("base64"),
      },
    ];

    const fetchImpl = jest.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ _embedded: { records: [{ sequence: 105 }] } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ records }),
      });

    const switcher = createSourceSwitcherWithConfig({
      horizonUrl: "https://horizon.example",
      fetchImpl: fetchImpl as never,
    });

    const result = await switcher.fetchEvents(100, 105, ["C123"], 10);
    // Only the single valid record is kept
    expect(result.events).toHaveLength(1);
    expect(result.events[0].id).toBe("evt-valid-1");
  });

  it("does not let highestLedger pass a dropped record's ledger (#368)", async () => {
    mockGetLatestLedger.mockRejectedValue(new Error("rpc down"));

    const records = [
      // Valid record at ledger 100
      {
        id: "evt-100",
        ledger: 100,
        ledger_close_time: "2025-01-01T00:00:00Z",
        contract_id: "C123",
        topic: [],
        value: xdr.ScVal.scvVoid().toXDR("base64"),
      },
      // Unusable record at ledger 102 (corrupted value)
      {
        id: "evt-102-bad",
        ledger: 102,
        ledger_close_time: "2025-01-01T00:00:00Z",
        contract_id: "C123",
        topic: [],
        value: "corrupted-xdr",
      },
      // Valid record at ledger 104
      {
        id: "evt-104",
        ledger: 104,
        ledger_close_time: "2025-01-01T00:00:00Z",
        contract_id: "C123",
        topic: [],
        value: xdr.ScVal.scvVoid().toXDR("base64"),
      },
    ];

    const fetchImpl = jest.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ _embedded: { records: [{ sequence: 110 }] } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ records }),
      });

    const switcher = createSourceSwitcherWithConfig({
      horizonUrl: "https://horizon.example",
      fetchImpl: fetchImpl as never,
    });

    const result = await switcher.fetchEvents(100, 110, ["C123"], 10);
    // Because ledger 102 was unusable, highestLedger must not pass 102
    expect(result.highestLedger).toBe(102);
  });

  it("requires explicit HORIZON_EVENTS_FALLBACK=true opt-in to activate Horizon fallback (#368)", async () => {
    const originalEnv = { ...process.env };
    try {
      process.env.HORIZON_URL_TESTNET = "https://horizon-testnet.stellar.org";
      delete process.env.HORIZON_EVENTS_FALLBACK;

      const loopWithoutOptIn = createLoopState("testnet");
      expect(await loopWithoutOptIn.sourceSwitcher.getActiveSourceName()).toBe("rpc");

      // Even if RPC is down, without opt-in it has no Horizon fallback source configured
      mockGetLatestLedger.mockRejectedValue(new Error("rpc down"));
      await expect(loopWithoutOptIn.sourceSwitcher.getLatestLedger()).rejects.toThrow(
        "[indexer] No healthy indexing source available."
      );

      // Now enable opt-in flag
      process.env.HORIZON_EVENTS_FALLBACK = "true";

      // Mock Horizon tip response
      const fetchMock = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ _embedded: { records: [{ sequence: 500 }] } }),
      });
      (globalThis as { fetch?: unknown }).fetch = fetchMock;

      const loopWithOptIn = createLoopState("testnet");

      const tip = await loopWithOptIn.sourceSwitcher.getLatestLedger();
      expect(tip).toBe(500);
      expect(await loopWithOptIn.sourceSwitcher.getActiveSourceName()).toBe("horizon");
    } finally {
      process.env = originalEnv;
    }
  });
});
