import { HttpError } from "../utils/errors";
import {
  parseODataFilter,
  parseODataSelect,
  projectRecord,
  ODataError,
  MAX_FILTER_LENGTH,
  MAX_FILTER_CLAUSES,
} from "../lib/odata";

describe("OData helper", () => {
  const fields = {
    id: { type: "number" as const },
    contractId: { type: "string" as const },
    ledger: { type: "number" as const },
    ledgerClosedAt: { type: "date" as const },
    eventType: { type: "string" as const },
    fromAddress: { type: "string" as const },
    toAddress: { type: "string" as const },
    amount: { type: "string" as const },
  };

  // ── Existing syntax tests ──────────────────────────────────────────────────

  it("parses a safe AND-only filter", () => {
    expect(parseODataFilter("ledger gt 100 and contains(contractId,'C')", fields)).toEqual({
      AND: [
        { ledger: { gt: 100 } },
        { contractId: { contains: "C", mode: "insensitive" } },
      ],
    });
  });

  it("rejects unsafe or unsupported filter expressions", () => {
    expect(() => parseODataFilter("ledger gt 100 or 1 eq 1", fields)).toThrow(/AND combinations/i);
    expect(() => parseODataFilter("contains(ledger,'1')", fields)).toThrow(/string fields/i);
  });

  it.each(["OR", "or", "and or", "C''OR"])(
    "keeps logical-operator text inside the quoted substring %s",
    (literal) => {
      expect(parseODataFilter(`contains(contractId,'${literal}')`, fields)).toEqual({
        contractId: { contains: literal.replace(/''/g, "'"), mode: "insensitive" },
      });
    },
  );

  it.each([" and ", " AND ", "\tand\t", "\nand\n"])(
    "splits an AND combination with separator %j outside the string",
    (separator) => {
      expect(parseODataFilter(`contains(contractId,'OR')${separator}ledger gt 100`, fields)).toEqual({
        AND: [
          { contractId: { contains: "OR", mode: "insensitive" } },
          { ledger: { gt: 100 } },
        ],
      });
    },
  );

  it("preserves escaped quotes and AND text in an equality literal", () => {
    expect(parseODataFilter("contractId eq 'C''OR and D' and ledger eq 100", fields)).toEqual({
      AND: [{ contractId: "C'OR and D" }, { ledger: 100 }],
    });
  });

  it.each([" or ", " OR ", "\tor\t"])(
    "still rejects an OR operator outside a quoted string (%j)",
    (separator) => {
      expect(() => parseODataFilter(`contains(contractId,'OR')${separator}ledger eq 100`, fields))
        .toThrow(/AND combinations/i);
    },
  );

  it("parses a projection list and rejects unknown fields", () => {
    expect(parseODataSelect("contractId, ledger", ["contractId", "ledger"])).toEqual(["contractId", "ledger"]);
    expect(() => parseODataSelect("contractId, hacked", ["contractId"])).toThrow(/Unsupported \$select field/i);
  });

  // ── Row-level evaluation: asserting on returned rows, not parse tree alone ─

  type TransferRow = {
    id: number;
    contractId: string;
    ledger: number;
    ledgerClosedAt: Date;
    eventType: string;
    fromAddress: string;
    toAddress: string;
    amount: string;
  };

  const SEEDED_ROWS: TransferRow[] = [
    {
      id: 1,
      contractId: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
      ledger: 1000,
      ledgerClosedAt: new Date("2025-01-01T00:00:00.000Z"),
      eventType: "transfer",
      fromAddress: "GBOB...",
      toAddress: "GALICE...",
      amount: "1000",
    },
    {
      id: 2,
      contractId: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
      ledger: 2000,
      ledgerClosedAt: new Date("2025-01-15T00:00:00.000Z"),
      eventType: "transfer",
      fromAddress: "GCAROL...",
      toAddress: "GALICE...",
      amount: "2000",
    },
    {
      id: 3,
      contractId: "CBWRAITH_STABLECOIN_CONTRACT_XYZ1234567890",
      ledger: 3000,
      ledgerClosedAt: new Date("2025-02-01T00:00:00.000Z"),
      eventType: "mint",
      fromAddress: "SYSTEM",
      toAddress: "GBOB...",
      amount: "50000",
    },
    {
      id: 4,
      contractId: "CBWRAITH_STABLECOIN_CONTRACT_XYZ1234567890",
      ledger: 4000,
      ledgerClosedAt: new Date("2025-02-15T00:00:00.000Z"),
      eventType: "burn",
      fromAddress: "GBOB...",
      toAddress: "SYSTEM",
      amount: "10000",
    },
    {
      id: 5,
      contractId: "CNFT_COLLECTION_TESTNET_WRAPPER_99999",
      ledger: 5000,
      ledgerClosedAt: new Date("2025-03-01T00:00:00.000Z"),
      eventType: "transfer",
      fromAddress: "GALICE...",
      toAddress: "GCAROL...",
      amount: "1",
    },
  ];

  /**
   * Evaluates a Prisma where-clause produced by parseODataFilter against in-memory rows,
   * matching Prisma's exact query semantics for scalar equality, numeric/date comparisons,
   * case-insensitive string containment, and AND conjunctions.
   */
  function evaluateWhere(where: Record<string, unknown> | undefined, row: TransferRow): boolean {
    if (!where) return true;

    if (Array.isArray(where.AND)) {
      return (where.AND as Record<string, unknown>[]).every((clause) => evaluateWhere(clause, row));
    }

    for (const [key, condition] of Object.entries(where)) {
      const rowValue = (row as Record<string, unknown>)[key];

      if (condition !== null && typeof condition === "object" && !(condition instanceof Date)) {
        const condObj = condition as Record<string, unknown>;

        if ("gt" in condObj) {
          const target = condObj.gt;
          if (target instanceof Date && rowValue instanceof Date) {
            if (rowValue.getTime() <= target.getTime()) return false;
          } else if (typeof rowValue === "number" && typeof target === "number") {
            if (rowValue <= target) return false;
          } else {
            return false;
          }
        }

        if ("lt" in condObj) {
          const target = condObj.lt;
          if (target instanceof Date && rowValue instanceof Date) {
            if (rowValue.getTime() >= target.getTime()) return false;
          } else if (typeof rowValue === "number" && typeof target === "number") {
            if (rowValue >= target) return false;
          } else {
            return false;
          }
        }

        if ("contains" in condObj) {
          const needle = String(condObj.contains).toLowerCase();
          const haystack = String(rowValue ?? "").toLowerCase();
          if (!haystack.includes(needle)) return false;
        }
      } else if (condition instanceof Date) {
        if (!(rowValue instanceof Date) || rowValue.getTime() !== condition.getTime()) {
          return false;
        }
      } else {
        if (rowValue !== condition) return false;
      }
    }

    return true;
  }

  function queryRows(filter: string | undefined): TransferRow[] {
    const where = parseODataFilter(filter, fields);
    return SEEDED_ROWS.filter((row) => evaluateWhere(where, row));
  }

  describe("operator correctness asserted on returned rows", () => {
    it("filters rows with 'eq' on string", () => {
      const rows = queryRows("eventType eq 'mint'");
      expect(rows).toHaveLength(1);
      expect(rows[0].id).toBe(3);
      expect(rows[0].eventType).toBe("mint");
    });

    it("filters rows with 'eq' on numeric ledger", () => {
      const rows = queryRows("ledger eq 2000");
      expect(rows).toHaveLength(1);
      expect(rows[0].id).toBe(2);
      expect(rows[0].ledger).toBe(2000);
    });

    it("filters rows with 'eq' on date timestamp", () => {
      const rows = queryRows("ledgerClosedAt eq '2025-02-01T00:00:00.000Z'");
      expect(rows).toHaveLength(1);
      expect(rows[0].id).toBe(3);
    });

    it("filters rows with 'gt' on number", () => {
      const rows = queryRows("ledger gt 3000");
      expect(rows.map((r) => r.id)).toEqual([4, 5]);
    });

    it("filters rows with 'lt' on number", () => {
      const rows = queryRows("ledger lt 3000");
      expect(rows.map((r) => r.id)).toEqual([1, 2]);
    });

    it("filters rows with 'gt' on date", () => {
      const rows = queryRows("ledgerClosedAt gt '2025-02-01T00:00:00.000Z'");
      expect(rows.map((r) => r.id)).toEqual([4, 5]);
    });

    it("filters rows with 'lt' on date", () => {
      const rows = queryRows("ledgerClosedAt lt '2025-02-01T00:00:00.000Z'");
      expect(rows.map((r) => r.id)).toEqual([1, 2]);
    });

    it("filters rows with 'contains' (case-insensitive) on string", () => {
      const rows = queryRows("contains(contractId, 'wraith')");
      expect(rows.map((r) => r.id)).toEqual([3, 4]);
    });

    it("combines multiple operators with 'and' across fields", () => {
      const rows = queryRows("ledger gt 1000 and ledger lt 5000 and eventType eq 'transfer'");
      expect(rows.map((r) => r.id)).toEqual([2]);
    });

    it("combines contains and numeric range with 'and'", () => {
      const rows = queryRows("contains(contractId, 'CDLZ') and ledger gt 1500");
      expect(rows.map((r) => r.id)).toEqual([2]);
    });

    it("returns empty array when no rows match filter criteria", () => {
      const rows = queryRows("ledger gt 99999");
      expect(rows).toEqual([]);
    });

    it("returns all rows when filter is undefined or empty", () => {
      expect(queryRows(undefined)).toHaveLength(5);
      expect(queryRows("   ")).toHaveLength(5);
    });
  });

  // ── Malformed input: refused with 400 naming the problem, never 500 ───────

  describe("malformed input and error categorization", () => {
    it("throws ODataError (HttpError 400) on unbalanced single quotes in comparison", () => {
      expect(() => parseODataFilter("contractId eq 'CDLZFC", fields)).toThrow(ODataError);
      expect(() => parseODataFilter("contractId eq 'CDLZFC", fields)).toThrow(/unbalanced single quote/i);
      try {
        parseODataFilter("contractId eq 'CDLZFC", fields);
      } catch (err) {
        expect(err).toBeInstanceOf(HttpError);
        expect((err as HttpError).status).toBe(400);
      }
    });

    it("throws ODataError (HttpError 400) on unbalanced single quotes in contains()", () => {
      expect(() => parseODataFilter("contains(contractId, 'unclosed)", fields)).toThrow(ODataError);
      expect(() => parseODataFilter("contains(contractId, 'unclosed)", fields)).toThrow(/unbalanced single quote/i);
    });

    it("throws ODataError (HttpError 400) on unbalanced parentheses", () => {
      expect(() => parseODataFilter("(ledger gt 100", fields)).toThrow(ODataError);
      expect(() => parseODataFilter("(ledger gt 100", fields)).toThrow(/unbalanced parentheses/i);
    });

    it("throws ODataError (HttpError 400) on unknown operators like ne, ge, le, like", () => {
      expect(() => parseODataFilter("ledger ne 100", fields)).toThrow(ODataError);
      expect(() => parseODataFilter("ledger ne 100", fields)).toThrow(/unsupported \$filter operator: ne/i);

      expect(() => parseODataFilter("ledger like '%100%'", fields)).toThrow(ODataError);
      expect(() => parseODataFilter("ledger like '%100%'", fields)).toThrow(/unsupported \$filter operator: like/i);
    });

    it("throws ODataError (HttpError 400) on unknown fields", () => {
      expect(() => parseODataFilter("secret_column eq 'xyz'", fields)).toThrow(ODataError);
      expect(() => parseODataFilter("secret_column eq 'xyz'", fields)).toThrow(/unsupported \$filter field: secret_column/i);
    });

    it("throws ODataError (HttpError 400) on unknown fields in $select", () => {
      expect(() => parseODataSelect("contractId, private_key", ["contractId", "ledger"])).toThrow(ODataError);
      expect(() => parseODataSelect("contractId, private_key", ["contractId", "ledger"])).toThrow(/unsupported \$select field: private_key/i);
    });

    it("throws ODataError (HttpError 400) on invalid identifier in $select", () => {
      expect(() => parseODataSelect("contractId, 123bad", ["contractId"])).toThrow(ODataError);
      expect(() => parseODataSelect("contractId, 123bad", ["contractId"])).toThrow(/unsupported \$select field: 123bad/i);
    });

    it("throws ODataError (HttpError 400) on invalid numeric literal", () => {
      expect(() => parseODataFilter("ledger eq 'not-a-number'", fields)).toThrow(ODataError);
      expect(() => parseODataFilter("ledger eq 'not-a-number'", fields)).toThrow(/invalid numeric value for ledger/i);
    });

    it("throws ODataError (HttpError 400) on invalid date literal", () => {
      expect(() => parseODataFilter("ledgerClosedAt eq 'not-a-date'", fields)).toThrow(ODataError);
      expect(() => parseODataFilter("ledgerClosedAt eq 'not-a-date'", fields)).toThrow(/invalid date value for ledgerClosedAt/i);
    });

    it("throws ODataError (HttpError 400) on non-string field in contains()", () => {
      expect(() => parseODataFilter("contains(ledger, '1000')", fields)).toThrow(ODataError);
      expect(() => parseODataFilter("contains(ledger, '1000')", fields)).toThrow(/contains\(\) is only supported for string fields: ledger/i);
    });

    it("throws ODataError (HttpError 400) on enormous filter expression exceeding length limit", () => {
      const hugeClause = "contractId eq '" + "A".repeat(MAX_FILTER_LENGTH + 10) + "'";
      expect(() => parseODataFilter(hugeClause, fields)).toThrow(ODataError);
      expect(() => parseODataFilter(hugeClause, fields)).toThrow(/exceeds maximum length/i);
    });

    it("throws ODataError (HttpError 400) on filter with excessive clauses", () => {
      const manyClauses = Array.from({ length: MAX_FILTER_CLAUSES + 5 }, (_, i) => `ledger gt ${i}`).join(" and ");
      expect(() => parseODataFilter(manyClauses, fields)).toThrow(ODataError);
      expect(() => parseODataFilter(manyClauses, fields)).toThrow(/exceeds maximum of 32 clauses/i);
    });

    it("throws ODataError (HttpError 400) on enormous select expression", () => {
      const hugeSelect = "contractId,".repeat(500);
      expect(() => parseODataSelect(hugeSelect, ["contractId"])).toThrow(ODataError);
      expect(() => parseODataSelect(hugeSelect, ["contractId"])).toThrow(/exceeds maximum length/i);
    });
  });

  // ── Bound parameters vs SQL injection: values are proven bound ────────────

  describe("values are proven bound, not interpolated", () => {
    it("binds SQL injection attempt as literal value and does not execute or split", () => {
      const hostileSql = "' OR '1'='1";
      const where = parseODataFilter(`contractId eq '${hostileSql.replace(/'/g, "''")}'`, fields);

      // Verify the parsed where clause binds the entire string as a literal string value
      expect(where).toEqual({ contractId: hostileSql });

      // Verify that evaluating against seeded rows does not match all rows (which an injection would)
      const matches = SEEDED_ROWS.filter((r) => evaluateWhere(where, r));
      expect(matches).toEqual([]);
    });

    it("binds DROP TABLE injection payload safely as inert data", () => {
      const hostilePayload = "'; DROP TABLE \"TokenTransfer\"; --";
      const where = parseODataFilter(`contractId eq '${hostilePayload.replace(/'/g, "''")}'`, fields);

      expect(where).toEqual({ contractId: hostilePayload });
      const matches = SEEDED_ROWS.filter((r) => evaluateWhere(where, r));
      expect(matches).toEqual([]);
    });

    it("binds UNION SELECT injection payload inside contains() safely", () => {
      const unionPayload = "' UNION SELECT * FROM \"users\" --";
      const where = parseODataFilter(`contains(contractId, '${unionPayload.replace(/'/g, "''")}')`, fields);

      expect(where).toEqual({
        contractId: {
          contains: unionPayload,
          mode: "insensitive",
        },
      });
      const matches = SEEDED_ROWS.filter((r) => evaluateWhere(where, r));
      expect(matches).toEqual([]);
    });

    it("refuses attempts to access columns outside defined fields", () => {
      expect(() => parseODataFilter("isSac eq 'true'", fields)).toThrow(/unsupported \$filter field: isSac/i);
      expect(() => parseODataFilter("network eq 'testnet'", fields)).toThrow(/unsupported \$filter field: network/i);
      expect(() => parseODataFilter("__proto__ eq 'polluted'", fields)).toThrow(/unsupported \$filter field: __proto__/i);
    });
  });

  // ── Record projection ($select / projectRecord) ───────────────────────────

  describe("projectRecord and $select", () => {
    const sampleRecord = {
      id: 1,
      contractId: "CDLZ...",
      amount: "10000000",
      ledger: 1000,
    };

    it("projects only selected fields when select list is provided", () => {
      const select = parseODataSelect("contractId, ledger", ["id", "contractId", "amount", "ledger"]);
      const projected = projectRecord(sampleRecord, select);
      expect(Object.keys(projected)).toEqual(["contractId", "ledger"]);
      expect(projected).toEqual({
        contractId: "CDLZ...",
        ledger: 1000,
      });
    });

    it("computes derived fields if requested", () => {
      const select = ["contractId", "displayAmount"];
      const derived = {
        displayAmount: (r: typeof sampleRecord) => `${Number(r.amount) / 10_000_000} XLM`,
      };
      const projected = projectRecord(sampleRecord, select, derived);
      expect(projected).toEqual({
        contractId: "CDLZ...",
        displayAmount: "1 XLM",
      });
    });

    it("returns all fields when select is empty or undefined", () => {
      const projected = projectRecord(sampleRecord, undefined);
      expect(projected).toEqual(sampleRecord);
    });
  });
});
