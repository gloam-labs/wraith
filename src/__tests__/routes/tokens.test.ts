import request from "supertest";
import { createApp } from "../../api";
import { withOpenApiResponseValidation } from "../../openapi/responseValidator";
import { fetchTokenMetadata } from "../../rpc";
import { _resetTokenCache, getTokenMetadata } from "../../tokenCache";

jest.mock("../../db", () => ({
  ...jest.requireActual("../../db"),
  prisma: {
    $queryRaw: jest.fn(),
    tokenMetadata: {
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn().mockResolvedValue(null),
      upsert: jest.fn().mockResolvedValue({}),
    },
  },
}));

jest.mock("../../rpc", () => ({
  ...jest.requireActual("../../rpc"),
  fetchTokenMetadata: jest.fn(),
  getLatestLedger: jest.fn().mockResolvedValue(1234),
}));

const mockFetchTokenMetadata = fetchTokenMetadata as jest.Mock;

describe("System route handlers", () => {
  const app = withOpenApiResponseValidation(createApp());
  const CONTRACT_A = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";
  const CONTRACT_B = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAFCT4";

  const originalEnv = { ...process.env };

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.NETWORKS = "testnet,mainnet";
    process.env.STELLAR_NETWORK = "testnet";
    _resetTokenCache();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  describe("GET /tokens", () => {
    it("returns cached token metadata for the selected network", async () => {
      mockFetchTokenMetadata.mockResolvedValue({
        symbol: "USDC",
        name: "USD Coin",
        decimals: 7,
      });
      await getTokenMetadata(CONTRACT_A, "testnet");

      const res = await request(app).get("/tokens?network=testnet");

      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.network).toBe("testnet");
      expect(res.body.tokens).toEqual([
        {
          network: "testnet",
          contractId: CONTRACT_A,
          symbol: "USDC",
          name: "USD Coin",
          decimals: 7,
        },
      ]);
    });

    it("returns an empty list when no tokens are cached", async () => {
      const res = await request(app).get("/tokens?network=mainnet");

      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.network).toBe("mainnet");
      expect(res.body.tokens).toEqual([]);
    });

    it("does not return tokens cached for another network", async () => {
      mockFetchTokenMetadata
        .mockResolvedValueOnce({ symbol: "TKN", name: "Test Token", decimals: 7 })
        .mockResolvedValueOnce({ symbol: "MKN", name: "Main Token", decimals: 2 });
      await getTokenMetadata(CONTRACT_A, "testnet");
      await getTokenMetadata(CONTRACT_B, "mainnet");

      const res = await request(app).get("/tokens?network=mainnet");

      expect(res.status).toBe(200);
      expect(res.body.tokens.map((t: { contractId: string }) => t.contractId)).toEqual([
        CONTRACT_B,
      ]);
      expect(res.body.tokens[0].symbol).toBe("MKN");
    });
  });
});
