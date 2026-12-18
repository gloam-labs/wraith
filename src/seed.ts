import {
  tokenTransferFixtures,
  nftTransferFixtures,
  accountSummaryFixtures,
  nftMetadataFixtures,
  hostFnLogFixtures,
  lpShareTransferFixtures,
} from "./fixtures";
import type { Network } from "./network";

export interface SeedArgs {
  network: Network;
  freshDates: boolean;
  reset: boolean;
}

export function parseSeedArgs(
  args: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env
): SeedArgs {
  const eq = args.find((arg) => arg.startsWith("--network="));
  const spaced = args.indexOf("--network");
  const networkValue = eq
    ? eq.slice("--network=".length)
    : spaced !== -1
      ? args[spaced + 1]
      : env.STELLAR_NETWORK || "testnet";

  if (networkValue !== "testnet" && networkValue !== "mainnet") {
    throw new Error(`Invalid network: "${networkValue}". Valid values: testnet, mainnet.`);
  }

  const freshDates = args.includes("--fresh-dates");
  const reset = args.includes("--reset");

  return {
    network: networkValue as Network,
    freshDates,
    reset,
  };
}

export function computeDateShiftMs(): number {
  const allDates: number[] = [
    ...tokenTransferFixtures.map((r) => new Date(r.ledgerClosedAt).getTime()),
    ...nftTransferFixtures.map((r) => new Date(r.ledgerClosedAt).getTime()),
    ...accountSummaryFixtures.map((r) => new Date(r.lastActivityAt).getTime()),
    ...nftMetadataFixtures.map((r) => new Date(r.fetchedAt ?? Date.now()).getTime()),
    ...hostFnLogFixtures.map((r) => new Date(r.ledgerClosedAt).getTime()),
    ...lpShareTransferFixtures.map((r) => new Date(r.ledgerClosedAt).getTime()),
  ];
  const maxTime = Math.max(...allDates);
  return Date.now() - maxTime;
}
