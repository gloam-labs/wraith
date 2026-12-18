/**
 * Seed script — inserts deterministic test data
 *
 * Inserts deterministic TokenTransfer, NftTransfer, AccountSummary, TokenMetadata,
 * NftMetadata, HostFnLog, LpShareTransfer, ContractTombstone, and IndexerState rows
 * for testing and development. Safe to run multiple times: uses skipDuplicates and
 * upsert on unique constraints so rows are never duplicated.
 *
 * Usage:
 *   npm run db:seed
 *   npm run db:seed -- --network=mainnet
 *   npm run db:seed -- --network mainnet
 *   npm run db:seed -- --fresh-dates
 *   npm run db:seed -- --reset
 *
 * Environment variables:
 *   DATABASE_URL          — Postgres connection string (required)
 *   NODE_ENV              — Refuses --reset if set to "production"
 */

import "dotenv/config";
import { prisma } from "../src/db";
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
} from "../src/fixtures";
import { resolveNetwork } from "../src/network";
import { parseSeedArgs, computeDateShiftMs, type SeedArgs } from "../src/seed";

export { parseSeedArgs, computeDateShiftMs, type SeedArgs };

export async function runSeed(options?: { args?: string[]; env?: NodeJS.ProcessEnv }) {
  const { network, freshDates, reset } = parseSeedArgs(options?.args, options?.env);
  console.log(`[seed] Seeding database for network: ${network} (freshDates=${freshDates}, reset=${reset})`);

  const networkName = resolveNetwork(network);

  if (reset) {
    if ((options?.env ?? process.env).NODE_ENV === "production") {
      throw new Error("[seed] Refusing to run --reset when NODE_ENV is production.");
    }

    const tables = [
      "TokenTransfer",
      "NftTransfer",
      "AccountSummary",
      "TokenMetadata",
      "NftMetadata",
      "HostFnLog",
      "LpShareTransfer",
      "ContractTombstone",
      "IndexerState",
    ];
    console.log(`[seed] Resetting seeded tables for network "${networkName}": ${tables.join(", ")}`);

    await prisma.tokenTransfer.deleteMany({ where: { network: networkName } });
    await prisma.nftTransfer.deleteMany({ where: { network: networkName } });
    await prisma.accountSummary.deleteMany({ where: { network: networkName } });
    await prisma.tokenMetadata.deleteMany({ where: { network: networkName } });
    await prisma.nftMetadata.deleteMany({ where: { network: networkName } });
    await prisma.hostFnLog.deleteMany({ where: { network: networkName } });
    await prisma.lpShareTransfer.deleteMany({ where: { network: networkName } });
    await prisma.contractTombstone.deleteMany({ where: { network: networkName } });
    await prisma.indexerState.deleteMany({ where: { network: networkName } });
  }

  const shiftMs = freshDates ? computeDateShiftMs() : 0;
  const shiftDate = (d: Date | string | number): Date =>
    shiftMs !== 0 ? new Date(new Date(d).getTime() + shiftMs) : new Date(d);

  // 1. Insert token transfers
  const tokenResult = await prisma.tokenTransfer.createMany({
    data: tokenTransferFixtures.map((r) => ({
      ...r,
      network: networkName,
      ledgerClosedAt: shiftDate(r.ledgerClosedAt),
    })),
    skipDuplicates: true,
  });
  console.log(`[seed] Inserted ${tokenResult.count} token transfer rows`);

  // 2. Insert NFT transfers
  const nftResult = await prisma.nftTransfer.createMany({
    data: nftTransferFixtures.map((r) => ({
      ...r,
      network: networkName,
      ledgerClosedAt: shiftDate(r.ledgerClosedAt),
    })),
    skipDuplicates: true,
  });
  console.log(`[seed] Inserted ${nftResult.count} NFT transfer rows`);

  // 3. Insert account summaries
  const summaryResult = await prisma.accountSummary.createMany({
    data: accountSummaryFixtures.map((r) => ({
      ...r,
      network: networkName,
      lastActivityAt: shiftDate(r.lastActivityAt),
    })),
    skipDuplicates: true,
  });
  console.log(`[seed] Inserted ${summaryResult.count} account summary rows`);

  // 4. Insert token metadata
  const tokenMetaResult = await prisma.tokenMetadata.createMany({
    data: tokenMetadataFixtures.map((r) => ({ ...r, network: networkName })),
    skipDuplicates: true,
  });
  console.log(`[seed] Inserted ${tokenMetaResult.count} token metadata rows`);

  // 5. Insert NFT metadata
  const nftMetaResult = await prisma.nftMetadata.createMany({
    data: nftMetadataFixtures.map((r) => ({
      ...r,
      network: networkName,
      fetchedAt: shiftDate(r.fetchedAt ?? Date.now()),
    })),
    skipDuplicates: true,
  });
  console.log(`[seed] Inserted ${nftMetaResult.count} NFT metadata rows`);

  // 6. Insert host function logs
  const hostFnResult = await prisma.hostFnLog.createMany({
    data: hostFnLogFixtures.map((r) => ({
      ...r,
      network: networkName,
      ledgerClosedAt: shiftDate(r.ledgerClosedAt),
    })),
    skipDuplicates: true,
  });
  console.log(`[seed] Inserted ${hostFnResult.count} host function log rows`);

  // 7. Insert LP share transfers
  const lpResult = await prisma.lpShareTransfer.createMany({
    data: lpShareTransferFixtures.map((r) => ({
      ...r,
      network: networkName,
      ledgerClosedAt: shiftDate(r.ledgerClosedAt),
    })),
    skipDuplicates: true,
  });
  console.log(`[seed] Inserted ${lpResult.count} LP share transfer rows`);

  // 8. Insert contract tombstones
  const tombstoneResult = await prisma.contractTombstone.createMany({
    data: contractTombstoneFixtures.map((r) => ({ ...r, network: networkName })),
    skipDuplicates: true,
  });
  console.log(`[seed] Inserted ${tombstoneResult.count} contract tombstone rows`);

  // 9. Upsert indexer state at highest seeded ledger
  const indexerStateResult = await prisma.indexerState.upsert({
    where: { network: networkName },
    create: { network: networkName, lastIndexedLedger: indexerStateFixture.lastIndexedLedger },
    update: { lastIndexedLedger: indexerStateFixture.lastIndexedLedger },
  });
  console.log(`[seed] IndexerState set to ledger ${indexerStateResult.lastIndexedLedger}`);

  console.log(`[seed] Done. Seeded ${network} with deterministic fixtures.`);
}

async function main() {
  await runSeed();
  await prisma.$disconnect();
}

if (process.env.NODE_ENV !== "test" && !process.argv[1]?.includes("jest")) {
  main().catch((err) => {
    console.error("[seed] Fatal error:", err);
    process.exit(1);
  });
}
