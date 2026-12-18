/**
 * Backfill database failures against real PostgreSQL (#374).
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Address, nativeToScVal, StrKey } from "@stellar/stellar-sdk";
import { prisma } from "../../src/db";
import { processChunkWithRetry } from "../../src/ingest/backfill";
import type { RawEvent } from "../../src/rpc";
import type { SourceSwitcher } from "../../src/indexer/sources";

const CONTRACT = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const EVENT_ID = "backfill-write-error-fixture-374";
const CONSTRAINT = "backfill_write_error_fixture_374";

const account = (seed: number) => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, seed));
const FROM = account(74);
const TO = account(75);

const event: RawEvent = {
  id: EVENT_ID,
  type: "contract",
  ledger: 105,
  ledgerClosedAt: "2026-12-18T00:00:00.000Z",
  contractId: CONTRACT,
  txHash: "backfill-write-error-fixture-tx",
  topic: [
    nativeToScVal("transfer", { type: "symbol" }),
    Address.fromString(FROM).toScVal(),
    Address.fromString(TO).toScVal(),
  ],
  value: nativeToScVal(42n, { type: "i128" }),
};

function assertSafeTestDatabase(databaseUrl: string | undefined): void {
  if (!databaseUrl) {
    throw new Error("DATABASE_URL must be set to run backfill integration tests");
  }
  const parsed = new URL(databaseUrl);
  const host = parsed.hostname.toLowerCase();
  const database = parsed.pathname.replace(/^\//, "").toLowerCase();
  const localHost = ["localhost", "127.0.0.1", "::1", "postgres", "db"].includes(host);
  const testDatabase =
    database === "wraith_test" || database.endsWith("_test") || database.startsWith("test_");
  if (!localHost || !testDatabase) {
    throw new Error(
      `Refusing to run backfill integration tests against non-test database: host=${host}, db=${database}`,
    );
  }
}

describe("backfill database failure handling on real PostgreSQL (#374)", () => {
  let createdTokenMetadata = false;

  beforeAll(async () => {
    assertSafeTestDatabase(process.env.DATABASE_URL);
    await prisma.$queryRaw`SELECT 1`;

    await prisma.$executeRawUnsafe(
      `ALTER TABLE "wraith"."TokenTransfer" DROP CONSTRAINT IF EXISTS "${CONSTRAINT}"`,
    );
    // Reject only this fixture event so PostgreSQL exercises the real write-error path.
    await prisma.$executeRawUnsafe(
      `ALTER TABLE "wraith"."TokenTransfer" ADD CONSTRAINT "${CONSTRAINT}" CHECK ("eventId" <> '${EVENT_ID}')`,
    );

    const tokenMetadata = await prisma.tokenMetadata.findUnique({
      where: { network_contractId: { network: "testnet", contractId: CONTRACT } },
    });
    if (!tokenMetadata) {
      await prisma.tokenMetadata.create({
        data: {
          network: "testnet",
          contractId: CONTRACT,
          symbol: "XLM",
          name: "Stellar Lumens",
          decimals: 7,
        },
      });
      createdTokenMetadata = true;
    }
  });

  afterAll(async () => {
    try {
      await prisma.$executeRawUnsafe(
        `ALTER TABLE "wraith"."TokenTransfer" DROP CONSTRAINT IF EXISTS "${CONSTRAINT}"`,
      );
      await prisma.tokenTransfer.deleteMany({
        where: { network: "testnet", eventId: EVENT_ID },
      });
      if (createdTokenMetadata) {
        await prisma.tokenMetadata.delete({
          where: { network_contractId: { network: "testnet", contractId: CONTRACT } },
        });
      }
    } finally {
      await prisma.$disconnect();
    }
  });

  it("retries a real transfer insert failure and returns the database error", async () => {
    let fetchCount = 0;
    const source: SourceSwitcher = {
      getLatestLedger: async () => 110,
      fetchEvents: async (startLedger, endLedger, contractIds) => {
        fetchCount++;
        const matchesRange = event.ledger >= startLedger && event.ledger < endLedger;
        const matchesContract = contractIds.includes(event.contractId);
        return {
          events: matchesRange && matchesContract ? [event] : [],
          highestLedger: 110,
        };
      },
      getActiveSourceName: async () => "integration-fixture",
    };

    const result = await processChunkWithRetry(
      { start: 100, end: 110 },
      [CONTRACT],
      source,
      { network: "testnet", knownLpPools: new Set(), notifyLive: false },
      undefined,
      1,
      0,
    );

    expect(fetchCount).toBe(2);
    expect(result.retries).toBe(1);
    expect(result.error).toBeInstanceOf(Error);
    expect(String(result.error)).toContain(CONSTRAINT);
    expect(
      await prisma.tokenTransfer.findFirst({
        where: { network: "testnet", eventId: EVENT_ID },
      }),
    ).toBeNull();
  });
});
