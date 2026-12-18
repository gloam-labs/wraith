/**
 * Fixture data validation test
 *
 * Verifies that the fixture data meets the acceptance criteria:
 * - Contains deterministic data across at least two addresses and two contracts
 * - Data structure matches the expected schema
 */

import { describe, it, expect } from "@jest/globals";
import { StrKey } from "@stellar/stellar-sdk";
import {
  tokenTransferFixtures,
  nftTransferFixtures,
  accountSummaryFixtures,
  tokenMetadataFixtures,
  nftMetadataFixtures,
  hostFnLogFixtures,
  lpShareTransferFixtures,
  contractTombstoneFixtures,
  indexerStateFixture,
  CONTRACT_A,
  CONTRACT_B,
  CONTRACT_C,
  ALICE,
  BOB,
  CAROL,
  DAVE,
} from "../fixtures";

describe("fixture data validation", () => {
  it("contains at least two addresses", () => {
    const addresses = new Set(
      tokenTransferFixtures.flatMap((t) => [t.fromAddress, t.toAddress].filter(Boolean))
    );
    expect(addresses.size).toBeGreaterThanOrEqual(2);
    expect(addresses.has(ALICE)).toBe(true);
    expect(addresses.has(BOB)).toBe(true);
  });

  it("contains at least two contracts", () => {
    const contracts = new Set(tokenTransferFixtures.map((t) => t.contractId));
    expect(contracts.size).toBeGreaterThanOrEqual(2);
    expect(contracts.has(CONTRACT_A)).toBe(true);
    expect(contracts.has(CONTRACT_B)).toBe(true);
  });

  it("has valid token transfer fixture structure", () => {
    expect(tokenTransferFixtures.length).toBeGreaterThan(0);
    tokenTransferFixtures.forEach((t) => {
      expect(t).toHaveProperty("contractId");
      expect(t).toHaveProperty("eventType");
      expect(t).toHaveProperty("amount");
      expect(t).toHaveProperty("ledger");
      expect(t).toHaveProperty("ledgerClosedAt");
      expect(t).toHaveProperty("txHash");
      expect(t).toHaveProperty("eventId");
    });
  });

  it("has valid NFT transfer fixture structure", () => {
    expect(nftTransferFixtures.length).toBeGreaterThan(0);
    nftTransferFixtures.forEach((t) => {
      expect(t).toHaveProperty("contractId");
      expect(t).toHaveProperty("tokenId");
      expect(t).toHaveProperty("ledger");
      expect(t).toHaveProperty("ledgerClosedAt");
      expect(t).toHaveProperty("txHash");
      expect(t).toHaveProperty("eventId");
    });
  });

  it("has valid account summary fixture structure", () => {
    expect(accountSummaryFixtures.length).toBeGreaterThan(0);
    accountSummaryFixtures.forEach((s) => {
      expect(s).toHaveProperty("address");
      expect(s).toHaveProperty("contractId");
      expect(s).toHaveProperty("totalSent");
      expect(s).toHaveProperty("totalReceived");
      expect(s).toHaveProperty("net");
      expect(s).toHaveProperty("txCount");
      expect(s).toHaveProperty("lastActivityAt");
    });
  });

  it("account summaries match the transfer data", () => {
    // Verify that the account summary fixtures contain data for the same addresses and contracts
    const summaryAddresses = new Set(accountSummaryFixtures.map((s) => s.address));
    const summaryContracts = new Set(accountSummaryFixtures.map((s) => s.contractId));

    expect(summaryAddresses.has(ALICE)).toBe(true);
    expect(summaryAddresses.has(BOB)).toBe(true);
    expect(summaryAddresses.has(CAROL)).toBe(true);
    expect(summaryContracts.has(CONTRACT_A)).toBe(true);
    expect(summaryContracts.has(CONTRACT_B)).toBe(true);
  });

  it("has valid token metadata fixtures with at least one non-7 decimals", () => {
    expect(tokenMetadataFixtures.length).toBeGreaterThanOrEqual(2);
    const decimals = tokenMetadataFixtures.map((m) => m.decimals);
    expect(decimals.some((d) => d !== 7)).toBe(true);
    tokenMetadataFixtures.forEach((m) => {
      expect(m).toHaveProperty("contractId");
      expect(m).toHaveProperty("symbol");
      expect(m).toHaveProperty("name");
      expect(typeof m.decimals).toBe("number");
      expect(m.contractId.startsWith("C")).toBe(true);
      expect(m.contractId.length).toBe(56);
    });
  });

  it("has valid NFT metadata fixtures matching seeded NFTs", () => {
    expect(nftMetadataFixtures.length).toBeGreaterThanOrEqual(2);
    nftMetadataFixtures.forEach((m) => {
      expect(m).toHaveProperty("contractId");
      expect(m).toHaveProperty("tokenId");
      expect(m).toHaveProperty("name");
      expect(m).toHaveProperty("tokenUri");
      expect(m.contractId.startsWith("C")).toBe(true);
      expect(m.contractId.length).toBe(56);
    });
  });

  it("has valid host function log fixtures with distinct functions", () => {
    expect(hostFnLogFixtures.length).toBeGreaterThanOrEqual(2);
    const functions = new Set(hostFnLogFixtures.map((h) => h.functionName));
    expect(functions.size).toBeGreaterThanOrEqual(2);
    hostFnLogFixtures.forEach((h) => {
      expect(h).toHaveProperty("contractId");
      expect(h).toHaveProperty("functionName");
      expect(h).toHaveProperty("args");
      expect(h).toHaveProperty("ledger");
      expect(h).toHaveProperty("txHash");
      expect(h).toHaveProperty("eventId");
      expect(h.contractId.startsWith("C")).toBe(true);
      expect(h.contractId.length).toBe(56);
    });
  });

  it("has valid LP share transfer fixtures with both deposit and withdraw", () => {
    expect(lpShareTransferFixtures.length).toBeGreaterThanOrEqual(2);
    const actions = new Set(lpShareTransferFixtures.map((lp) => lp.action));
    expect(actions.has("deposit")).toBe(true);
    expect(actions.has("withdraw")).toBe(true);
    lpShareTransferFixtures.forEach((lp) => {
      expect(lp).toHaveProperty("poolId");
      expect(lp).toHaveProperty("action");
      expect(lp).toHaveProperty("shares");
      expect(lp).toHaveProperty("ledger");
      expect(StrKey.isValidContract(lp.poolId)).toBe(true);
      if (lp.fromAddress) expect(StrKey.isValidEd25519PublicKey(lp.fromAddress)).toBe(true);
      if (lp.toAddress) expect(StrKey.isValidEd25519PublicKey(lp.toAddress)).toBe(true);
    });
  });

  it("has valid contract tombstone fixture", () => {
    expect(contractTombstoneFixtures.length).toBeGreaterThanOrEqual(1);
    contractTombstoneFixtures.forEach((ct) => {
      expect(ct).toHaveProperty("contractId");
      expect(ct).toHaveProperty("liveUntilLedger");
      expect(ct).toHaveProperty("detectedLedger");
      expect(ct.detectedLedger).toBeGreaterThan(ct.liveUntilLedger);
      expect(StrKey.isValidContract(ct.contractId)).toBe(true);
    });
  });

  it("has indexerStateFixture set to highest seeded ledger (2006)", () => {
    const highestLedger = Math.max(...tokenTransferFixtures.map((t) => t.ledger));
    expect(indexerStateFixture.lastIndexedLedger).toBe(highestLedger);
    expect(indexerStateFixture.lastIndexedLedger).toBe(2006);
  });

  it("validates that all new fixture addresses pass StrKey validation", () => {
    expect(StrKey.isValidContract(CONTRACT_A)).toBe(true);
    expect(StrKey.isValidContract(CONTRACT_C)).toBe(true);
    expect(StrKey.isValidEd25519PublicKey(ALICE)).toBe(true);
    expect(StrKey.isValidEd25519PublicKey(DAVE)).toBe(true);
  });
});
