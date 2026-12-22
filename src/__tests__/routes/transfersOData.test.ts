import request from "supertest";

jest.mock("../../db", () => {
  const actualOData = jest.requireActual("../../lib/odata");
  const TRANSFER_FIELD_TYPES = {
    id: { type: "number" as const },
    contractId: { type: "string" as const },
    eventType: { type: "string" as const },
    fromAddress: { type: "string" as const },
    toAddress: { type: "string" as const },
    amount: { type: "string" as const },
    ledger: { type: "number" as const },
    ledgerClosedAt: { type: "date" as const },
    txHash: { type: "string" as const },
    eventId: { type: "string" as const },
    createdAt: { type: "date" as const },
  };
  const TRANSFER_SELECTABLE_FIELDS = [
    "id",
    "contractId",
    "eventType",
    "fromAddress",
    "toAddress",
    "amount",
    "ledger",
    "ledgerClosedAt",
    "txHash",
    "eventId",
    "isSac",
    "createdAt",
    "displayAmount",
    "direction",
  ];

  return {
    getLastIndexedLedger: jest.fn().mockResolvedValue(1000),
    getLastIndexedState: jest.fn().mockResolvedValue({ ledger: 1000 }),
    queryTransfers: jest.fn().mockImplementation(async (params: { filter?: string; select?: string[] }) => {
      // Replicate the real db.ts OData parsing behaviour
      actualOData.parseODataFilter(params.filter, TRANSFER_FIELD_TYPES);
      actualOData.parseODataSelect(params.select?.join(","), TRANSFER_SELECTABLE_FIELDS);
      return {
        total: 1,
        transfers: [
          {
            id: 1,
            contractId: "CDLZ...",
            amount: "10000000",
            ledger: 1000,
            fromAddress: "GBOB...",
            toAddress: "GALICE...",
            eventType: "transfer",
            ledgerClosedAt: new Date("2025-01-01T00:00:00Z"),
          },
        ],
        hasMore: false,
        nextCursor: null,
      };
    }),
    queryAllTransfers: jest.fn(),
    queryByTxHash: jest.fn(),
    querySummary: jest.fn(),
    getNftOwner: jest.fn(),
    getNftMetadata: jest.fn(),
    prisma: {
      $queryRaw: jest.fn(),
      tokenMetadata: { findMany: jest.fn().mockResolvedValue([]) },
    },
  };
});

jest.mock("../../rpc", () => ({
  getLatestLedger: jest.fn().mockResolvedValue(1005),
  validateNetworkConfig: jest.fn(),
}));

jest.mock("../../indexer", () => ({
  getAllIndexerStats: jest.fn().mockReturnValue({}),
  runningNetworks: jest.fn().mockReturnValue([]),
  getIndexerStats: jest
    .fn()
    .mockReturnValue({ startedAt: "2024-01-01T00:00:00.000Z", uptimeSeconds: 0, totalIndexed: 0 }),
  isIndexerRunning: jest.fn().mockReturnValue(true),
  isIndexerStopped: jest.fn().mockReturnValue(false),
  getIndexerUnstartedReason: jest.fn().mockReturnValue(undefined),
}));

import { createApp } from "../../api";

describe("OData HTTP query route integration", () => {
  const app = createApp();
  const ALICE = "GALICE35QUYQLGO6P7OLW4BZWNMMGGUWNPLRVPLCBVG7YNVDZKUDIW4KN";

  it("returns 200 for a well-formed $filter query", async () => {
    const res = await request(app)
      .get(`/transfers/incoming/${ALICE}?$filter=ledger gt 500 and contains(contractId,'C')`)
      .expect(200);

    expect(res.body.transfers).toBeDefined();
    expect(res.body.transfers).toHaveLength(1);
  });

  it("refuses unbalanced single quotes with 400, never 500", async () => {
    const res = await request(app)
      .get(`/transfers/incoming/${ALICE}?$filter=contractId eq 'CDLZ`)
      .expect(400);

    expect(res.body.code).toBe("invalid_request");
    expect(res.body.error).toMatch(/unbalanced single quote/i);
    expect(res.status).not.toBe(500);
  });

  it("refuses unbalanced parentheses with 400, never 500", async () => {
    const res = await request(app)
      .get(`/transfers/incoming/${ALICE}?$filter=(ledger gt 100`)
      .expect(400);

    expect(res.body.code).toBe("invalid_request");
    expect(res.body.error).toMatch(/unbalanced parentheses/i);
    expect(res.status).not.toBe(500);
  });

  it("refuses unknown operators (e.g. ne, like) with 400 naming the problem, never 500", async () => {
    const res = await request(app)
      .get(`/transfers/incoming/${ALICE}?$filter=ledger ne 100`)
      .expect(400);

    expect(res.body.code).toBe("invalid_request");
    expect(res.body.error).toMatch(/unsupported \$filter operator: ne/i);
    expect(res.status).not.toBe(500);
  });

  it("refuses unknown fields with 400 naming the problem, never 500", async () => {
    const res = await request(app)
      .get(`/transfers/incoming/${ALICE}?$filter=unauthorized_field eq 'hack'`)
      .expect(400);

    expect(res.body.code).toBe("invalid_request");
    expect(res.body.error).toMatch(/unsupported \$filter field: unauthorized_field/i);
    expect(res.status).not.toBe(500);
  });

  it("refuses restricted or prototype pollution fields with 400, never 500", async () => {
    const res = await request(app)
      .get(`/transfers/incoming/${ALICE}?$filter=__proto__ eq 'polluted'`)
      .expect(400);

    expect(res.body.code).toBe("invalid_request");
    expect(res.body.error).toMatch(/unsupported \$filter field: __proto__/i);
    expect(res.status).not.toBe(500);
  });

  it("refuses unsupported fields in $select with 400, never 500", async () => {
    const res = await request(app)
      .get(`/transfers/incoming/${ALICE}?$select=contractId,secret_col`)
      .expect(400);

    expect(res.body.code).toBe("invalid_request");
    expect(res.body.error).toMatch(/unsupported \$select field: secret_col/i);
    expect(res.status).not.toBe(500);
  });

  it("refuses an enormous $filter expression with 400, never 500", async () => {
    const huge = "contractId eq '" + "A".repeat(2100) + "'";
    const res = await request(app)
      .get(`/transfers/incoming/${ALICE}?$filter=${encodeURIComponent(huge)}`)
      .expect(400);

    expect(res.body.code).toBe("invalid_request");
    expect(res.body.error).toMatch(/exceeds maximum length/i);
    expect(res.status).not.toBe(500);
  });

  it("treats SQL injection payload as bound data literal rather than raw SQL", async () => {
    const sqlInjection = "' OR '1'='1";
    const odataEscaped = sqlInjection.replace(/'/g, "''");
    const res = await request(app)
      .get(`/transfers/incoming/${ALICE}?$filter=${encodeURIComponent(`contractId eq '${odataEscaped}'`)}`)
      .expect(200);

    expect(res.body.transfers).toBeDefined();
  });
});
