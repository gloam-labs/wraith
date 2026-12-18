import { readFileSync } from "node:fs";
import { resolve } from "node:path";

describe("sql/001_ohlc_aggregates.sql static verification", () => {
  const sqlPath = resolve(__dirname, "../../sql/001_ohlc_aggregates.sql");
  const sql = readFileSync(sqlPath, "utf8");

  it("does not use CockroachDB STRING data type", () => {
    // CockroachDB uses STRING; Postgres requires TEXT or VARCHAR
    expect(sql).not.toMatch(/\bcontract_id\s+STRING\b/i);
    expect(sql).not.toMatch(/\bbucket_size\s+STRING\b/i);
    expect(sql).toMatch(/\bcontract_id\s+TEXT\b/i);
    expect(sql).toMatch(/\bbucket_size\s+TEXT\b/i);
  });

  it("places ORDER BY inside ARRAY_AGG for PostgreSQL compatibility", () => {
    // Postgres requires ARRAY_AGG(... ORDER BY ...), not ARRAY_AGG(...) ORDER BY ...
    expect(sql).toContain('ARRAY_AGG(CAST("amount" AS NUMERIC) ORDER BY "ledgerClosedAt" ASC, "id" ASC)');
    expect(sql).toContain('ARRAY_AGG(CAST("amount" AS NUMERIC) ORDER BY "ledgerClosedAt" DESC, "id" DESC)');
    // Ensure no instance has ORDER BY after the closing parenthesis of ARRAY_AGG
    expect(sql).not.toMatch(/ARRAY_AGG\s*\([^()]*(?:\([^()]*\)[^()]*)*\)\s+ORDER\s+BY/i);
  });

  it("correctly maps open_price, high_price, low_price, close_price without swap", () => {
    // In new_candles CTE:
    // open_price is derived from first event in chronological order (ASC)
    expect(sql).toContain('AS open_price');
    expect(sql).toContain('AS high_price');
    expect(sql).toContain('AS low_price');
    expect(sql).toContain('AS close_price');

    // In INSERT target:
    expect(sql).toMatch(
      /INSERT\s+INTO\s+ohlc\.candles_1m\s*\(\s*time_bucket\s*,\s*contract_id\s*,\s*open_price\s*,\s*high_price\s*,\s*low_price\s*,\s*close_price\s*,\s*volume\s*,\s*tx_count\s*\)/i,
    );

    // In SELECT list from new_candles:
    expect(sql).toMatch(
      /SELECT\s+time_bucket\s*,\s*contract_id\s*,\s*open_price\s*,\s*high_price\s*,\s*low_price\s*,\s*close_price\s*,\s*volume\s*,\s*tx_count\s+FROM\s+new_candles/i,
    );
  });

  it("tracks inserted vs updated rows via PostgreSQL xmax cast", () => {
    expect(sql).toMatch(/RETURNING\s+\(xmax::text\s*=\s*'0'\)\s+AS\s+is_inserted/i);
    expect(sql).toMatch(/COUNT\s*\(\s*\*\s*\)\s+FILTER\s*\(\s*WHERE\s+is_inserted\s*\)/i);
    expect(sql).toMatch(/COUNT\s*\(\s*\*\s*\)\s+FILTER\s*\(\s*WHERE\s+NOT\s+is_inserted\s*\)/i);
  });

  it("uses idempotent DDL constructs", () => {
    expect(sql).toMatch(/CREATE\s+SCHEMA\s+IF\s+NOT\s+EXISTS\s+ohlc/i);
    expect(sql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+ohlc\.candles_1m/i);
    expect(sql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+ohlc\.candles_1h/i);
    expect(sql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+ohlc\.candles_1d/i);
    expect(sql).toMatch(/CREATE\s+OR\s+REPLACE\s+FUNCTION\s+ohlc\.refresh_candles_1m/i);
    expect(sql).toMatch(/CREATE\s+OR\s+REPLACE\s+FUNCTION\s+ohlc\.refresh_candles_1h/i);
    expect(sql).toMatch(/CREATE\s+OR\s+REPLACE\s+FUNCTION\s+ohlc\.refresh_candles_1d/i);
  });
});
