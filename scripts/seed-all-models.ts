/**
 * Universal Seed Script for Schema Additive Compatibility Checks
 *
 * Ensures at least one row exists in EVERY table defined in prisma/schema.prisma.
 * Uses deterministic fake data only — no real personal data, NINs, phone numbers,
 * or bank details.
 *
 * Safe to run multiple times: uses skipDuplicates where supported, or upsert.
 */

import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import {
  tokenTransferFixtures,
  nftTransferFixtures,
  accountSummaryFixtures,
} from "../src/fixtures";
import { resolveNetwork } from "../src/network";

const prisma = new PrismaClient();

export async function seedAllModels(network: string = "testnet"): Promise<{ seededCount: number; modelsCovered: string[] }> {
  const networkName = resolveNetwork(network as any);
  const now = new Date();
  const dummyContractId = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADUMMY";
  const dummyWallet = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADUMMY";
  const dummyTxHash = "0000000000000000000000000000000000000000000000000000000000000001";
  const dummyEventId = "0000000001-0000000001";

  console.log(`[seed-all] Seeding all models for network: ${networkName}`);

  // 1. TokenTransfer
  await prisma.tokenTransfer.createMany({
    data: tokenTransferFixtures.map((r) => ({ ...r, network: networkName })),
    skipDuplicates: true,
  });

  // 2. NftTransfer
  await prisma.nftTransfer.createMany({
    data: nftTransferFixtures.map((r) => ({ ...r, network: networkName })),
    skipDuplicates: true,
  });

  // 3. AccountSummary
  await prisma.accountSummary.createMany({
    data: accountSummaryFixtures.map((r) => ({ ...r, network: networkName })),
    skipDuplicates: true,
  });

  // 4. HostFnLog
  await prisma.hostFnLog.createMany({
    data: [
      {
        network: networkName,
        contractId: dummyContractId,
        functionName: "transfer",
        args: ["dummy_arg"],
        ledger: 1000,
        ledgerClosedAt: now,
        txHash: dummyTxHash,
        eventId: dummyEventId,
      },
    ],
    skipDuplicates: true,
  });

  // 5. StealthAnnouncement
  await prisma.stealthAnnouncement.createMany({
    data: [
      {
        network: networkName,
        contractId: dummyContractId,
        ledger: 1000,
        ledgerClosedAt: now,
        txHash: dummyTxHash,
        eventId: dummyEventId,
        viewTag: 42,
        ephemeralPublicKey: "04dummy_public_key",
        sealedNote: "dummy_sealed_note",
      },
    ],
    skipDuplicates: true,
  });

  // 6. NftMetadata
  await prisma.nftMetadata.createMany({
    data: [
      {
        network: networkName,
        contractId: dummyContractId,
        tokenId: "1",
        name: "Test NFT",
        symbol: "TNFT",
      },
    ],
    skipDuplicates: true,
  });

  // 7. LpShareTransfer
  await prisma.lpShareTransfer.createMany({
    data: [
      {
        network: networkName,
        poolId: dummyContractId,
        action: "deposit",
        shares: "1000000",
        ledger: 1000,
        ledgerClosedAt: now,
        txHash: dummyTxHash,
        eventId: dummyEventId,
      },
    ],
    skipDuplicates: true,
  });

  // 8. KnownLpPool
  await prisma.knownLpPool.createMany({
    data: [
      {
        network: networkName,
        poolId: dummyContractId,
        tokenA: "CTOKENAAAA",
        tokenB: "CTOKENBBBB",
      },
    ],
    skipDuplicates: true,
  });

  // 9. WebhookSubscription
  let sub = await prisma.webhookSubscription.findFirst({ where: { url: "https://example.invalid/webhook" } });
  if (!sub) {
    sub = await prisma.webhookSubscription.create({
      data: {
        url: "https://example.invalid/webhook",
        secret: "whsec_dummysharedsecretforwebhookseeding12345",
        updatedAt: now,
      },
    });
  }

  // 10. WebhookDelivery (child of WebhookSubscription)
  await prisma.webhookDelivery.createMany({
    data: [
      {
        network: networkName,
        subscriptionId: sub.id,
        eventId: dummyEventId,
        payload: { event: "test" },
        status: "delivered",
        updatedAt: now,
      },
    ],
    skipDuplicates: true,
  });

  // 11. IndexerState
  await prisma.indexerState.upsert({
    where: { network: networkName },
    update: {},
    create: {
      network: networkName,
      lastIndexedLedger: 1000,
      updatedAt: now,
    },
  });

  // 12. IndexerCheckpoint
  await prisma.indexerCheckpoint.createMany({
    data: [
      {
        network: networkName,
        batchId: "batch_001",
        lastLedger: 1000,
        updatedAt: now,
      },
    ],
    skipDuplicates: true,
  });

  // 13. RetentionJobRun
  await prisma.retentionJobRun.createMany({
    data: [
      {
        jobName: "prune_old_events",
        finishedAt: now,
        deletedCount: 0,
      },
    ],
    skipDuplicates: true,
  });

  // 14. ContractTombstone
  await prisma.contractTombstone.createMany({
    data: [
      {
        network: networkName,
        contractId: dummyContractId,
        liveUntilLedger: 999,
        detectedLedger: 1000,
      },
    ],
    skipDuplicates: true,
  });

  // 15. BackfillCursor
  await prisma.backfillCursor.upsert({
    where: { network: networkName },
    update: {},
    create: {
      network: networkName,
      startLedger: 100,
      endLedger: 1000,
      nextLedger: 500,
      updatedAt: now,
    },
  });

  // 16. TokenMetadata
  await prisma.tokenMetadata.upsert({
    where: {
      network_contractId: {
        network: networkName,
        contractId: dummyContractId,
      },
    },
    update: {},
    create: {
      network: networkName,
      contractId: dummyContractId,
      symbol: "TEST",
      name: "Test Token",
      decimals: 7,
      updatedAt: now,
    },
  });

  // 17. OfframpOrder
  await prisma.offrampOrder.createMany({
    data: [
      {
        network: networkName,
        orderId: "order_test_001",
        publicId: "pub_test_001",
        idempotencyKey: "idem_test_001",
        walletAddress: dummyWallet,
        depositAddress: dummyWallet,
        amountStableCoin: "100.00",
        amountNGN: "150000.00",
        rate: "1500.00",
        updatedAt: now,
      },
    ],
    skipDuplicates: true,
  });

  // 18. NgnOrder
  await prisma.ngnOrder.createMany({
    data: [
      {
        network: networkName,
        kind: "onramp",
        orderId: "ngn_test_001",
        customerRef: "cust_test_001",
        walletAddress: dummyWallet,
        coin: "USDC",
        amountStableCoin: "50.00",
        amountNGN: "75000.00",
        rate: "1500.00",
        updatedAt: now,
      },
    ],
    skipDuplicates: true,
  });

  // 19. FeePolicy
  await prisma.feePolicy.createMany({
    data: [
      {
        id: "default_policy",
        network: networkName,
        flatFee: 0.1,
      },
    ],
    skipDuplicates: true,
  });

  // 20. FeeQuote
  await prisma.feeQuote.createMany({
    data: [
      {
        network: networkName,
        assetCode: "USDC",
        fee: 0.25,
        basis: "flat",
        policyId: "default_policy",
      },
    ],
    skipDuplicates: true,
  });

  // 21. MoneyFailure
  await prisma.moneyFailure.createMany({
    data: [
      {
        network: networkName,
        rail: "linq",
        kind: "transfer_failed",
        orderId: "fail_test_001",
        message: "Synthetic test failure message",
        updatedAt: now,
      },
    ],
    skipDuplicates: true,
  });

  // 22. DiscordMember
  await prisma.discordMember.upsert({
    where: { discordUserId: "123456789012345678" },
    update: {},
    create: {
      discordUserId: "123456789012345678",
      username: "fake_discord_user",
    },
  });

  // 23. DiscordLinkCode
  await prisma.discordLinkCode.upsert({
    where: { code: "LINK-0000" },
    update: {},
    create: {
      code: "LINK-0000",
      discordUserId: "123456789012345678",
      discordUsername: "fake_discord_user",
      expiresAt: new Date(now.getTime() + 86400000),
    },
  });

  // 24. DiscordGithubRequest
  await prisma.discordGithubRequest.upsert({
    where: { discordUserId: "123456789012345678" },
    update: {},
    create: {
      discordUserId: "123456789012345678",
      deviceCode: "dev_test_code",
      userCode: "USER-001",
      expiresAt: new Date(now.getTime() + 86400000),
    },
  });

  // 25. PushToken
  await prisma.pushToken.createMany({
    data: [
      {
        network: networkName,
        token: "ExponentPushToken[synthetic_dummy_token_12345]",
        updatedAt: now,
      },
    ],
    skipDuplicates: true,
  });

  // 26. PushTicket
  await prisma.pushTicket.createMany({
    data: [
      {
        network: networkName,
        tokenHash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        message: { title: "Test Notification", body: "Hello" },
        status: "ok",
      },
    ],
    skipDuplicates: true,
  });

  // Audit all models
  const modelNames = [
    "tokenTransfer",
    "hostFnLog",
    "stealthAnnouncement",
    "nftTransfer",
    "nftMetadata",
    "lpShareTransfer",
    "knownLpPool",
    "accountSummary",
    "webhookSubscription",
    "webhookDelivery",
    "indexerState",
    "indexerCheckpoint",
    "retentionJobRun",
    "contractTombstone",
    "backfillCursor",
    "tokenMetadata",
    "offrampOrder",
    "ngnOrder",
    "feePolicy",
    "feeQuote",
    "moneyFailure",
    "discordMember",
    "discordLinkCode",
    "discordGithubRequest",
    "pushToken",
    "pushTicket",
  ];

  let totalRows = 0;
  for (const m of modelNames) {
    const count = await (prisma as any)[m].count();
    if (count === 0) {
      throw new Error(`[seed-all] Model ${m} has 0 rows after seeding! Every model must be seeded.`);
    }
    totalRows += count;
  }

  console.log(`[seed-all] Successfully verified all ${modelNames.length} models have rows (total rows across tables: ${totalRows}).`);
  return { seededCount: totalRows, modelsCovered: modelNames };
}

async function main() {
  try {
    await seedAllModels();
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error("[seed-all] Error seeding models:", err);
    process.exit(1);
  });
}
