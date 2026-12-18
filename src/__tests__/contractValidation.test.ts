/**
 * Tests for #452: validation of NETWORKS and contract lists.
 *
 * Verifies that:
 *  - Typos in NETWORKS are detected and reported via `unrecognisedNetworks`.
 *  - `enabledNetworks()` continues to return only valid networks without throwing.
 *  - An ID failing `StrKey.isValidContract` is rejected with a warning naming the variable and entry.
 *  - A `G...` Stellar account address is rejected the same way.
 *  - Valid IDs in the same list are preserved and watched.
 *  - Repeated calls log the warning only once per variable per process.
 *  - If all IDs are invalid, `planNetworks` handles "no contracts to watch" without exiting.
 *  - No malformed input causes the process to exit.
 */

import { StrKey } from "@stellar/stellar-sdk";
import {
  parseContractList,
  _resetWarnedContractIds,
} from "../indexer/contracts";
import {
  resolveNftContractIds,
  resolveSacContractIds,
  planNetworks,
  setIndexerUnstarted,
} from "../indexer";
import { resolveLpPoolIds } from "../indexer/lp-shares";
import { enabledNetworks, unrecognisedNetworks } from "../network";

const contract = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
const VALID_C1 = contract(1);
const VALID_C2 = contract(2);
const VALID_C3 = contract(3);

// A valid G... Stellar account address (not a contract address)
const ACCOUNT_G = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 99));

const ORIGINAL_ENV = process.env;

beforeEach(() => {
  process.env = { ...ORIGINAL_ENV };
  _resetWarnedContractIds();
  delete process.env.NETWORKS;
  delete process.env.NFT_CONTRACT_IDS;
  delete process.env.NFT_CONTRACT_IDS_TESTNET;
  delete process.env.NFT_CONTRACT_IDS_MAINNET;
  delete process.env.SAC_CONTRACT_IDS;
  delete process.env.SAC_CONTRACT_IDS_TESTNET;
  delete process.env.SAC_CONTRACT_IDS_MAINNET;
  delete process.env.CONTRACT_IDS;
  delete process.env.LP_POOL_CONTRACT_IDS;
  delete process.env.LP_POOL_CONTRACT_IDS_TESTNET;
  delete process.env.LP_POOL_CONTRACT_IDS_MAINNET;
  delete process.env.STELLAR_NETWORK;
});

afterAll(() => {
  process.env = ORIGINAL_ENV;
});

describe("NETWORKS validation (#452)", () => {
  it("detects unrecognised network entries such as 'mainet'", () => {
    process.env.NETWORKS = "testnet,mainet";
    expect(unrecognisedNetworks()).toEqual(["mainet"]);
    // enabledNetworks continues to return valid networks and drops the typo
    expect(enabledNetworks()).toEqual(["testnet"]);
  });

  it("returns empty array when all networks are valid", () => {
    process.env.NETWORKS = "testnet,mainnet";
    expect(unrecognisedNetworks()).toEqual([]);
    expect(enabledNetworks()).toEqual(["testnet", "mainnet"]);
  });

  it("handles whitespace and trailing commas cleanly", () => {
    process.env.NETWORKS = " testnet , , typo_chain , mainnet ";
    expect(unrecognisedNetworks()).toEqual(["typo_chain"]);
    expect(enabledNetworks()).toEqual(["testnet", "mainnet"]);
  });
});

describe("parseContractList shared helper (#452)", () => {
  it("returns valid contract IDs trimmed and deduplicated", () => {
    const raw = `  ${VALID_C1} , ${VALID_C2} , ${VALID_C1}  `;
    const ids = parseContractList(raw, "TEST_VAR");
    expect(ids).toEqual([VALID_C1, VALID_C2]);
  });

  it("drops invalid contract IDs and logs one warning naming variable and bad entry", () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const raw = `${VALID_C1},not_a_contract,${VALID_C2}`;
    const ids = parseContractList(raw, "MY_CONTRACT_LIST");

    expect(ids).toEqual([VALID_C1, VALID_C2]);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      'ignoring "not_a_contract" in MY_CONTRACT_LIST: not a valid contract address'
    );
    warnSpy.mockRestore();
  });

  it("rejects G... account addresses with a warning naming the variable and entry", () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const raw = `${VALID_C1},${ACCOUNT_G}`;
    const ids = parseContractList(raw, "SAC_CONTRACT_IDS");

    expect(ids).toEqual([VALID_C1]);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      `ignoring "${ACCOUNT_G}" in SAC_CONTRACT_IDS: not a valid contract address`
    );
    warnSpy.mockRestore();
  });

  it("logs a given warning only once per variable per process across ten calls", () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const raw = `bad_contract_id,${VALID_C1}`;

    for (let i = 0; i < 10; i++) {
      const ids = parseContractList(raw, "REPEATED_VAR");
      expect(ids).toEqual([VALID_C1]);
    }

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      'ignoring "bad_contract_id" in REPEATED_VAR: not a valid contract address'
    );
    warnSpy.mockRestore();
  });

  it("does not throw or exit on malformed, null, or empty input", () => {
    expect(parseContractList(undefined, "VAR")).toEqual([]);
    expect(parseContractList("", "VAR")).toEqual([]);
    expect(parseContractList("   ", "VAR")).toEqual([]);
    expect(parseContractList(",,,", "VAR")).toEqual([]);
  });
});

describe("resolveNftContractIds (#452)", () => {
  it("filters out invalid IDs and retains valid IDs", () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    process.env.NFT_CONTRACT_IDS_TESTNET = `${VALID_C1},invalid_nft,${VALID_C2}`;

    const ids = resolveNftContractIds("testnet");
    expect(ids).toEqual([VALID_C1, VALID_C2]);
    expect(warnSpy).toHaveBeenCalledWith(
      'ignoring "invalid_nft" in NFT_CONTRACT_IDS_TESTNET: not a valid contract address'
    );
    warnSpy.mockRestore();
  });
});

describe("resolveLpPoolIds (#452)", () => {
  it("filters out invalid IDs and retains valid IDs", () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    process.env.LP_POOL_CONTRACT_IDS = `${VALID_C2},bad_pool_id,${ACCOUNT_G}`;

    const ids = resolveLpPoolIds();
    expect(ids).toEqual([VALID_C2]);
    expect(warnSpy).toHaveBeenCalledTimes(2);
    warnSpy.mockRestore();
  });
});

describe("resolveSacContractIds (#452)", () => {
  it("filters out invalid IDs and retains valid IDs", () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    process.env.SAC_CONTRACT_IDS_TESTNET = `${VALID_C3},bad_sac,${ACCOUNT_G}`;

    const ids = resolveSacContractIds("testnet");
    expect(ids).toEqual([VALID_C3]);
    warnSpy.mockRestore();
  });

  it("returns empty array when all explicit SAC IDs are invalid, without falling back to XLM SAC", () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    process.env.SAC_CONTRACT_IDS_TESTNET = "bad_sac_1,bad_sac_2";

    const ids = resolveSacContractIds("testnet");
    expect(ids).toEqual([]);
    warnSpy.mockRestore();
  });
});

describe("planNetworks handles all-bad contract IDs without crashing (#452)", () => {
  it("routes through 'no contracts to watch' when invalid contract IDs are dropped", () => {
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});

    // Explicitly configure only bad contracts on mainnet (which has no default SAC)
    process.env.STELLAR_NETWORK = "mainnet";
    process.env.NETWORKS = "mainnet";
    process.env.SOROBAN_RPC_URL_MAINNET = "https://mainnet.stellar.rpc";
    process.env.SAC_CONTRACT_IDS_MAINNET = "bad_sac_id";
    process.env.NFT_CONTRACT_IDS_MAINNET = "bad_nft_id";
    process.env.LP_POOL_CONTRACT_IDS_MAINNET = "bad_lp_id";

    // planNetworks should handle the empty watch list gracefully and return []
    const planned = planNetworks(["mainnet"]);
    expect(planned).toEqual([]);
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining("[indexer/mainnet] NOT STARTED — no contracts to watch on mainnet")
    );

    errSpy.mockRestore();
    warnSpy.mockRestore();
  });
});
