import request from "supertest";
import { createApp } from "../../api";
import { queryPopularAssets } from "../../db";
import { withOpenApiResponseValidation } from "../../openapi/responseValidator";
import { windowToDate, VALID_WINDOWS, VALID_SORT_BY } from "../../routes/assets/popular";

// Mock the DB module
jest.mock("../../db", () => ({
  ...jest.requireActual("../../db"),
  queryPopularAssets: jest.fn(),
  prisma: { $queryRaw: jest.fn() },
}));

// Mock rpc getLatestLedger to prevent network timeouts during middleware health checks
jest.mock("../../rpc", () => ({
  ...jest.requireActual("../../rpc"),
  getLatestLedger: jest.fn().mockResolvedValue(1234),
}));

const mockQueryPopularAssets = queryPopularAssets as jest.MockedFunction<typeof queryPopularAssets>;

describe("Popular assets route handlers (GET /assets/popular)", () => {
  const app = withOpenApiResponseValidation(createApp());
  const CONTRACT_A = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";

  beforeEach(() => {
    mockQueryPopularAssets.mockReset();
    mockQueryPopularAssets.mockResolvedValue({
      total: 1,
      assets: [
        {
          contractId: CONTRACT_A,
          transferCount: BigInt(42),
          volume: "10000000",
        },
      ],
    });
  });

  describe("Query validation & enum checking (Issue #297)", () => {
    it("rejects unknown window query value with 400 and code invalid_request", async () => {
      const res = await request(app).get("/assets/popular?window=7days");

      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        error: "window must be one of: 1h, 24h, 7d",
        code: "invalid_request",
      });
      expect(mockQueryPopularAssets).not.toHaveBeenCalled();
    });

    it("rejects invalid window query parameter like '30d'", async () => {
      const res = await request(app).get("/assets/popular?window=30d");

      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        error: "window must be one of: 1h, 24h, 7d",
        code: "invalid_request",
      });
      expect(mockQueryPopularAssets).not.toHaveBeenCalled();
    });

    it("rejects unknown by query value with 400 and code invalid_request", async () => {
      const res = await request(app).get("/assets/popular?by=market_cap");

      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        error: "by must be one of: transfers, volume",
        code: "invalid_request",
      });
      expect(mockQueryPopularAssets).not.toHaveBeenCalled();
    });

    it("rejects invalid by query value like 'foo'", async () => {
      const res = await request(app).get("/assets/popular?by=foo");

      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        error: "by must be one of: transfers, volume",
        code: "invalid_request",
      });
      expect(mockQueryPopularAssets).not.toHaveBeenCalled();
    });
  });

  describe("Accepted values & default behavior", () => {
    it("uses default window (24h) and by (transfers) when omitted", async () => {
      const res = await request(app).get("/assets/popular");

      expect(res.status).toBe(200);
      expect(res.body.window).toBe("24h");
      expect(res.body.by).toBe("transfers");
      expect(res.body.limit).toBe(20);
      expect(res.body.offset).toBe(0);
      expect(res.body.total).toBe(1);
      expect(res.body.assets).toHaveLength(1);
      expect(res.body.assets[0].contractId).toBe(CONTRACT_A);
      expect(res.body.assets[0].transferCount).toBe(42);
      expect(res.body.assets[0].volume).toBe("10000000");

      expect(mockQueryPopularAssets).toHaveBeenCalledWith(
        expect.objectContaining({
          by: "transfers",
          limit: 20,
          offset: 0,
        })
      );
    });

    it.each(["1h", "24h", "7d"] as const)(
      "accepts valid window parameter '%s'",
      async (windowVal) => {
        const res = await request(app).get(`/assets/popular?window=${windowVal}`);

        expect(res.status).toBe(200);
        expect(res.body.window).toBe(windowVal);
        expect(mockQueryPopularAssets).toHaveBeenCalled();
      }
    );

    it.each(["transfers", "volume"] as const)(
      "accepts valid by parameter '%s'",
      async (byVal) => {
        const res = await request(app).get(`/assets/popular?by=${byVal}`);

        expect(res.status).toBe(200);
        expect(res.body.by).toBe(byVal);
        expect(mockQueryPopularAssets).toHaveBeenCalledWith(
          expect.objectContaining({
            by: byVal,
          })
        );
      }
    );

    it("accepts pagination parameters limit and offset", async () => {
      const res = await request(app).get("/assets/popular?limit=10&offset=30");

      expect(res.status).toBe(200);
      expect(res.body.limit).toBe(10);
      expect(res.body.offset).toBe(30);
      expect(mockQueryPopularAssets).toHaveBeenCalledWith(
        expect.objectContaining({
          limit: 10,
          offset: 30,
        })
      );
    });

    it("forwards database errors to error middleware", async () => {
      const rawApp = createApp();
      mockQueryPopularAssets.mockRejectedValue(new Error("DB connection failure"));

      const res = await request(rawApp).get("/assets/popular");
      expect(res.status).toBe(500);
      expect(res.body.error).toBe("Internal server error");
    });
  });

  describe("windowToDate unit tests", () => {
    it("computes approximately 1h ago for '1h'", () => {
      const before = Date.now();
      const d = windowToDate("1h");
      const after = Date.now();

      const diffMs = (before + after) / 2 - d.getTime();
      const expectedMs = 60 * 60 * 1000;
      expect(Math.abs(diffMs - expectedMs)).toBeLessThan(1000);
    });

    it("computes approximately 24h ago for '24h'", () => {
      const before = Date.now();
      const d = windowToDate("24h");
      const after = Date.now();

      const diffMs = (before + after) / 2 - d.getTime();
      const expectedMs = 24 * 60 * 60 * 1000;
      expect(Math.abs(diffMs - expectedMs)).toBeLessThan(1000);
    });

    it("computes approximately 7d ago for '7d'", () => {
      const before = Date.now();
      const d = windowToDate("7d");
      const after = Date.now();

      const diffMs = (before + after) / 2 - d.getTime();
      const expectedMs = 7 * 24 * 60 * 60 * 1000;
      expect(Math.abs(diffMs - expectedMs)).toBeLessThan(1000);
    });

    it("throws an explicit Error instead of silently defaulting for unknown window", () => {
      expect(() => windowToDate("unknown_window")).toThrow(
        'Invalid window: "unknown_window". Must be one of: 1h, 24h, 7d'
      );
    });

    it("exports VALID_WINDOWS and VALID_SORT_BY sets", () => {
      expect(Array.from(VALID_WINDOWS)).toEqual(["1h", "24h", "7d"]);
      expect(Array.from(VALID_SORT_BY)).toEqual(["transfers", "volume"]);
    });
  });
});
