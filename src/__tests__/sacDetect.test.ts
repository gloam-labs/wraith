/**
 * Tests for SAC (Stellar Asset Contract) detection (#136).
 *
 * Covers the pure executable/instance classifiers plus the cached, injectable
 * detectSac / detectSacBatch / tagSacTransfers helpers. No network is used — a
 * fake instance fetcher is injected throughout.
 */

import { Asset, Networks, xdr } from "@stellar/stellar-sdk";
import { DEFAULT_XLM_SAC_MAINNET, DEFAULT_XLM_SAC_TESTNET } from "../indexer";
import {
  executableIsSac,
  instanceValIsSac,
  detectSac,
  detectSacBatch,
  tagSacTransfers,
  _clearSacCache,
  type InstanceFetcher,
} from "../indexer/sac-detect";

function sacInstanceVal(): xdr.ScVal {
  return xdr.ScVal.scvContractInstance(
    new xdr.ScContractInstance({
      executable: xdr.ContractExecutable.contractExecutableStellarAsset(),
      storage: null,
    }),
  );
}

function wasmInstanceVal(): xdr.ScVal {
  return xdr.ScVal.scvContractInstance(
    new xdr.ScContractInstance({
      executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.alloc(32, 7)),
      storage: null,
    }),
  );
}

beforeEach(() => {
  _clearSacCache();
});

describe("executableIsSac", () => {
  it("is true for the Stellar Asset executable", () => {
    expect(executableIsSac(xdr.ContractExecutable.contractExecutableStellarAsset())).toBe(true);
  });

  it("is false for a Wasm executable", () => {
    expect(executableIsSac(xdr.ContractExecutable.contractExecutableWasm(Buffer.alloc(32)))).toBe(false);
  });
});

describe("instanceValIsSac", () => {
  it("is true for a SAC contract instance", () => {
    expect(instanceValIsSac(sacInstanceVal())).toBe(true);
  });

  it("is false for a Wasm contract instance", () => {
    expect(instanceValIsSac(wasmInstanceVal())).toBe(false);
  });

  it("is false for a non-instance ScVal", () => {
    expect(instanceValIsSac(xdr.ScVal.scvU32(1))).toBe(false);
  });
});

describe("detectSac", () => {
  it("returns true for known native XLM SACs without fetching", async () => {
    const fetcher = jest.fn<Promise<xdr.ScVal | null>, [string]>();
    await expect(
      Promise.all([
        detectSac(DEFAULT_XLM_SAC_MAINNET, fetcher),
        detectSac(DEFAULT_XLM_SAC_TESTNET, fetcher),
      ]),
    ).resolves.toEqual([true, true]);
    expect(fetcher).not.toHaveBeenCalled();
  });

  // Derived from the SDK rather than from our own constants, so a wrong
  // constant fails here instead of being confirmed by a test that reads it.
  it.each([
    ["mainnet", Networks.PUBLIC],
    ["testnet", Networks.TESTNET],
  ] as const)("recognizes the SDK-derived %s native XLM SAC without fetching", async (network, passphrase) => {
    const fetcher = jest.fn<Promise<xdr.ScVal | null>, [string]>();
    const contractId = Asset.native().contractId(passphrase);
    await expect(detectSac(contractId, fetcher, network)).resolves.toBe(true);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("does not treat the standalone native SAC as a known mainnet or testnet contract", async () => {
    const contractId = Asset.native().contractId(Networks.STANDALONE);
    const fetcher = jest.fn(async () => null);
    await expect(detectSac(contractId, fetcher, "mainnet")).resolves.toBe(false);
    await expect(detectSac(contractId, fetcher, "testnet")).resolves.toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("classifies a SAC via the injected fetcher", async () => {
    const fetcher: InstanceFetcher = async () => sacInstanceVal();
    await expect(detectSac("CSACTOKEN", fetcher)).resolves.toBe(true);
  });

  it("classifies a Wasm token as not a SAC", async () => {
    const fetcher: InstanceFetcher = async () => wasmInstanceVal();
    await expect(detectSac("CWASMTOKEN", fetcher)).resolves.toBe(false);
  });

  it("treats an unresolvable instance as not a SAC and asks again on the second call", async () => {
    const fetcher = jest.fn(async () => null);
    await expect(detectSac("CUNKNOWN", fetcher)).resolves.toBe(false);
    await expect(detectSac("CUNKNOWN", fetcher)).resolves.toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("treats an explicit no-instance as clean 'no' and caches it", async () => {
    const fetcher = jest.fn(async () => ({ status: "no-instance" as const }));
    await expect(detectSac("CNOINSTANCE", fetcher)).resolves.toBe(false);
    await expect(detectSac("CNOINSTANCE", fetcher)).resolves.toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("retries after a failure and caches once success is achieved", async () => {
    let call = 0;
    const fetcher = jest.fn(async () => {
      call++;
      if (call === 1) {
        return { status: "failed" as const, error: new Error("RPC timeout") };
      }
      return sacInstanceVal();
    });

    // Call 1: fails, returns false, not cached
    await expect(detectSac("CRECOVER", fetcher)).resolves.toBe(false);
    // Call 2: succeeds, returns true, cached
    await expect(detectSac("CRECOVER", fetcher)).resolves.toBe(true);
    // Call 3: cached, fetcher not called
    await expect(detectSac("CRECOVER", fetcher)).resolves.toBe(true);

    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("retries when the fetcher throws an exception", async () => {
    let call = 0;
    const fetcher = jest.fn(async () => {
      call++;
      if (call === 1) throw new Error("ECONNRESET");
      return wasmInstanceVal();
    });

    await expect(detectSac("CTHROW", fetcher)).resolves.toBe(false);
    await expect(detectSac("CTHROW", fetcher)).resolves.toBe(false);
    await expect(detectSac("CTHROW", fetcher)).resolves.toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("does not query on every call when a contract keeps failing repeatedly", async () => {
    const fetcher = jest.fn(async () => null);

    // Call 1: attempt 1 failure (0 delay, immediate retry allowed)
    await expect(detectSac("CFAILING", fetcher)).resolves.toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(1);

    // Call 2: attempt 2 failure (cooldown set to 1000ms)
    await expect(detectSac("CFAILING", fetcher)).resolves.toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(2);

    // Call 3: immediate next call within cooldown period -> skipped!
    await expect(detectSac("CFAILING", fetcher)).resolves.toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(2); // still 2
  });

  it("resumes queries after backoff cooldown elapses", async () => {
    jest.useFakeTimers();
    try {
      const fetcher = jest.fn(async () => null);

      await expect(detectSac("CCOOLDOWN", fetcher)).resolves.toBe(false); // attempt 1
      await expect(detectSac("CCOOLDOWN", fetcher)).resolves.toBe(false); // attempt 2 (1s cooldown)
      expect(fetcher).toHaveBeenCalledTimes(2);

      // Within 1s: suppressed
      jest.advanceTimersByTime(500);
      await expect(detectSac("CCOOLDOWN", fetcher)).resolves.toBe(false);
      expect(fetcher).toHaveBeenCalledTimes(2);

      // After 1s: retried (attempt 3, 2s cooldown)
      jest.advanceTimersByTime(600);
      await expect(detectSac("CCOOLDOWN", fetcher)).resolves.toBe(false);
      expect(fetcher).toHaveBeenCalledTimes(3);

      // Within next 2s: suppressed
      jest.advanceTimersByTime(1000);
      await expect(detectSac("CCOOLDOWN", fetcher)).resolves.toBe(false);
      expect(fetcher).toHaveBeenCalledTimes(3);

      // After 2s: retried
      jest.advanceTimersByTime(1100);
      await expect(detectSac("CCOOLDOWN", fetcher)).resolves.toBe(false);
      expect(fetcher).toHaveBeenCalledTimes(4);
    } finally {
      jest.useRealTimers();
    }
  });

  it("caches results so each contract is fetched at most once", async () => {
    const fetcher = jest.fn(async () => wasmInstanceVal());
    await detectSac("CCACHED", fetcher);
    await detectSac("CCACHED", fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe("detectSacBatch", () => {
  it("de-duplicates contract IDs", async () => {
    const fetcher = jest.fn(async () => sacInstanceVal());
    const result = await detectSacBatch(["CA", "CA", "CB"], fetcher);
    expect(result.get("CA")).toBe(true);
    expect(result.get("CB")).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});

describe("tagSacTransfers", () => {
  it("sets isSac on every record based on its contract", async () => {
    const fetcher: InstanceFetcher = async (id) =>
      id === "CSAC" ? sacInstanceVal() : wasmInstanceVal();

    const records = [
      { contractId: "CSAC", isSac: false },
      { contractId: "CWASM", isSac: false },
      { contractId: "CSAC", isSac: false },
    ];

    await tagSacTransfers(records, fetcher);

    expect(records.map((r) => r.isSac)).toEqual([true, false, true]);
  });

  it("returns the same array reference for empty input", async () => {
    const empty: Array<{ contractId: string; isSac?: boolean }> = [];
    await expect(tagSacTransfers(empty)).resolves.toBe(empty);
  });
});
