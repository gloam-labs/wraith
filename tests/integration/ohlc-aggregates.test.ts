/**
 * Integration test for sql/001_ohlc_aggregates.sql (#439).
 *
 * Applies the SQL file to the Docker Postgres, inserts a handful of
 * TokenTransfer rows with known amounts and times, runs each refresh
 * function, and checks open, high, low, close, volume and count for a
 * one-minute, one-hour and one-day bucket.
 *
 * Also verifies:
 *  - A second refresh with no new rows changes nothing.
 *  - Adding rows in a later ledger for an existing bucket updates the
 *    candle rather than doubling it.
 *  - The file applies cleanly a second time (idempotency).
 *
 * Requirements: the Docker Postgres from docker-compose.test.yml must be
 * running and reachable via DATABASE_URL / DIRECT_DATABASE_URL.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execSync } from "child_process";
import path from "path";
import { Client } from "pg";

const DB_URL =
  process.env.DIRECT_DATABASE_URL ||
  process.env.DATABASE_URL ||
  "postgresql://wraith:wraith@localhost:55432/wraith_test";

const SQL_FILE = path.resolve(
  new URL(".", import.meta.url).pathname,
  "../../sql/001_ohlc_aggregates.sql",
);

// A synthetic contract id — a valid-length Stellar contract address that
// belongs to nobody (all bytes 0x07, encoded via StrKey).
const CONTRACT = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";

// Two synthetic sender/receiver addresses.
const ALICE = "GDWCO35QUYQLGO6P7OLW4BZWNMMGGUWNPLRVPLCBVG7YNVDZKUDIW4KN";
const BOB   = "GCXOO7OIJZ2HEOZODLOEISNVO6CBPK4PISRJCZYRFT37H7XGHDLB3C7O";

function applyFile(client: Client, filePath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    // We use psql via execSync rather than the pg driver so we get the same
    // execution path a DBA would use: multi-statement files, PL/pgSQL bodies
    // and DO blocks all work without driver escaping issues.
    try {
      const urlMatch = DB_URL.match(
        /^postgresql?:\/\/([^:]+):([^@]*)@([^:/]+):?(\d+)?\/(.+)$/,
      );
      if (!urlMatch) throw new Error(`Cannot parse DATABASE_URL: ${DB_URL}`);
      const [, user, pass, host, port = "5432", dbname] = urlMatch;
      execSync(`psql -v ON_ERROR_STOP=1 -f "${filePath}"`, {
        env: {
          ...process.env,
          PGHOST: host,
          PGPORT: port,
          PGUSER: user,
          PGPASSWORD: pass,
          PGDATABASE: dbname,
        },
        stdio: "pipe",
      });
      resolve();
    } catch (err) {
      reject(err);
    }
  });
}

describe("sql/001_ohlc_aggregates.sql", () => {
  let client: Client;

  beforeAll(async () => {
    client = new Client({ connectionString: DB_URL });
    await client.connect();

    // Clean up any leftovers from a previous failed run.
    await client.query(`DROP SCHEMA IF EXISTS ohlc CASCADE`);

    // Also clear the rows we're about to insert.
    await client.query(
      `DELETE FROM wraith."TokenTransfer" WHERE "contractId" = $1`,
      [CONTRACT],
    );

    // Apply the file for the first time.
    await applyFile(client, SQL_FILE);
  });

  afterAll(async () => {
    await client.query(`DROP SCHEMA IF EXISTS ohlc CASCADE`);
    await client.query(
      `DELETE FROM wraith."TokenTransfer" WHERE "contractId" = $1`,
      [CONTRACT],
    );
    await client.end();
  });

  it("applies cleanly to an empty Postgres (tables and functions exist)", async () => {
    const { rows } = await client.query(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'ohlc'
       ORDER BY table_name`,
    );
    const names = rows.map((r: { table_name: string }) => r.table_name);
    expect(names).toContain("candles_1m");
    expect(names).toContain("candles_1h");
    expect(names).toContain("candles_1d");
    expect(names).toContain("last_update");

    const { rows: fns } = await client.query(
      `SELECT routine_name FROM information_schema.routines
       WHERE routine_schema = 'ohlc'
       ORDER BY routine_name`,
    );
    const fnNames = fns.map((r: { routine_name: string }) => r.routine_name);
    expect(fnNames).toContain("refresh_candles_1m");
    expect(fnNames).toContain("refresh_candles_1h");
    expect(fnNames).toContain("refresh_candles_1d");
  });

  it("applies cleanly a second time (idempotency)", async () => {
    // Should not throw.
    await expect(applyFile(client, SQL_FILE)).resolves.toBeUndefined();
  });

  /**
   * Insert a known set of transfers and verify OHLC values after refresh.
   *
   * Transfers in one bucket (ledger 100–102, same minute/hour/day):
   *   - T1: amount=100 at 2026-01-01 00:00:10 UTC (the open)
   *   - T2: amount=500 at 2026-01-01 00:00:20 UTC (the high)
   *   - T3: amount= 50 at 2026-01-01 00:00:30 UTC (the low)
   *   - T4: amount=200 at 2026-01-01 00:00:40 UTC (the close)
   *
   * Expected OHLC: open=100, high=500, low=50, close=200,
   *                volume=850, tx_count=4
   */
  it("computes correct open, high, low, close, volume and count for all three buckets", async () => {
    // Reset the last_update cursor so the refresh picks up ledger 100+.
    await client.query(
      `UPDATE ohlc.last_update SET last_ledger = 0`,
    );

    // Insert the test transfers.
    const transfers = [
      { ledger: 100, amount: "100", at: "2026-01-01T00:00:10Z" },
      { ledger: 101, amount: "500", at: "2026-01-01T00:00:20Z" },
      { ledger: 102, amount: "50",  at: "2026-01-01T00:00:30Z" },
      { ledger: 103, amount: "200", at: "2026-01-01T00:00:40Z" },
    ];

    for (const [i, t] of transfers.entries()) {
      await client.query(
        `INSERT INTO wraith."TokenTransfer"
           ("id", "eventId", "txHash", "contractId", "eventType",
            "fromAddress", "toAddress", "amount", "ledger",
            "ledgerClosedAt", "network", "createdAt")
         VALUES ($1, $2, $3, $4, 'transfer', $5, $6, $7, $8, $9, 'testnet', NOW())`,
        [
          i + 1000,
          `ohlc-test-${i}`,
          `0000000000000000000000000000000000000000000000000000000000000${i}`,
          CONTRACT,
          ALICE,
          BOB,
          t.amount,
          t.ledger,
          t.at,
        ],
      );
    }

    // Run all three refresh functions.
    await client.query(`SELECT * FROM ohlc.refresh_candles_1m()`);
    await client.query(`SELECT * FROM ohlc.refresh_candles_1h()`);
    await client.query(`SELECT * FROM ohlc.refresh_candles_1d()`);

    async function fetchCandle(table: string): Promise<Record<string, unknown>> {
      const { rows } = await client.query(
        `SELECT open_price, high_price, low_price, close_price,
                volume, tx_count
           FROM ohlc.${table}
          WHERE contract_id = $1`,
        [CONTRACT],
      );
      expect(rows).toHaveLength(1);
      return rows[0] as Record<string, unknown>;
    }

    for (const table of ["candles_1m", "candles_1h", "candles_1d"]) {
      const row = await fetchCandle(table);
      // open is the first amount (ledger 100 → amount 100)
      expect(Number(row.open_price)).toBe(100);
      expect(Number(row.high_price)).toBe(500);
      expect(Number(row.low_price)).toBe(50);
      // close is the last amount (ledger 103 → amount 200)
      expect(Number(row.close_price)).toBe(200);
      expect(Number(row.volume)).toBe(850);
      expect(Number(row.tx_count)).toBe(4);
    }
  });

  it("open is the first amount in the bucket and low is the smallest", async () => {
    // The previous test already inserted this data; re-query the 1m candle.
    const { rows } = await client.query(
      `SELECT open_price, low_price FROM ohlc.candles_1m WHERE contract_id = $1`,
      [CONTRACT],
    );
    expect(rows).toHaveLength(1);
    // open must be 100 (first transfer), not 50 (smallest).
    expect(Number(rows[0].open_price)).toBe(100);
    // low must be 50 (smallest), not 100 (first).
    expect(Number(rows[0].low_price)).toBe(50);
  });

  it("a second refresh with no new transfers changes nothing", async () => {
    const before = await client.query(
      `SELECT open_price, high_price, low_price, close_price, volume, tx_count
         FROM ohlc.candles_1m WHERE contract_id = $1`,
      [CONTRACT],
    );

    // Run the refresh again — no new ledgers, so cursor is already at max.
    await client.query(`SELECT * FROM ohlc.refresh_candles_1m()`);

    const after = await client.query(
      `SELECT open_price, high_price, low_price, close_price, volume, tx_count
         FROM ohlc.candles_1m WHERE contract_id = $1`,
      [CONTRACT],
    );

    expect(after.rows).toEqual(before.rows);
  });

  it("adding transfers in a later ledger for an existing bucket updates the candle, not doubles it", async () => {
    // Insert two more transfers in the same minute/hour/day bucket (same day).
    // ledger 104: amount=1000 (new high), ledger 105: amount=10 (new low)
    for (const [i, t] of [
      { ledger: 104, amount: "1000", at: "2026-01-01T00:00:50Z" },
      { ledger: 105, amount: "10",   at: "2026-01-01T00:00:55Z" },
    ].entries()) {
      await client.query(
        `INSERT INTO wraith."TokenTransfer"
           ("id", "eventId", "txHash", "contractId", "eventType",
            "fromAddress", "toAddress", "amount", "ledger",
            "ledgerClosedAt", "network", "createdAt")
         VALUES ($1, $2, $3, $4, 'transfer', $5, $6, $7, $8, $9, 'testnet', NOW())`,
        [
          i + 2000,
          `ohlc-test-extra-${i}`,
          `0000000000000000000000000000000000000000000000000000000000001${i}`,
          CONTRACT,
          ALICE,
          BOB,
          t.amount,
          t.ledger,
          t.at,
        ],
      );
    }

    await client.query(`SELECT * FROM ohlc.refresh_candles_1m()`);

    const { rows } = await client.query(
      `SELECT open_price, high_price, low_price, close_price, volume, tx_count
         FROM ohlc.candles_1m WHERE contract_id = $1`,
      [CONTRACT],
    );

    // Still exactly one candle row (not doubled).
    expect(rows).toHaveLength(1);
    const row = rows[0] as Record<string, unknown>;
    // open stays 100 (first transfer of the original batch, by ledgerClosedAt).
    expect(Number(row.open_price)).toBe(100);
    // new high from the second batch
    expect(Number(row.high_price)).toBe(1000);
    // new low from the second batch
    expect(Number(row.low_price)).toBe(10);
    // close is now 10 (latest by ledgerClosedAt)
    expect(Number(row.close_price)).toBe(10);
    // volume: 850 (original) + 1010 (new) = 1860
    expect(Number(row.volume)).toBe(1860);
    expect(Number(row.tx_count)).toBe(6);
  });

  it("refresh functions return honest inserted and updated counts", async () => {
    // Reset for a clean count.
    await client.query(`TRUNCATE ohlc.candles_1m, ohlc.candles_1h, ohlc.candles_1d`);
    await client.query(`UPDATE ohlc.last_update SET last_ledger = 0`);
    await client.query(
      `DELETE FROM wraith."TokenTransfer" WHERE "contractId" = $1`,
      [CONTRACT],
    );

    // Insert two transfers in different minutes (two new candles after first refresh).
    await client.query(
      `INSERT INTO wraith."TokenTransfer"
         ("id", "eventId", "txHash", "contractId", "eventType",
          "fromAddress", "toAddress", "amount", "ledger",
          "ledgerClosedAt", "network", "createdAt")
       VALUES
         (3000, 'ohlc-cnt-0', $1, $2, 'transfer', $3, $4, '100', 10,
          '2026-02-01T00:00:00Z', 'testnet', NOW()),
         (3001, 'ohlc-cnt-1', $1, $2, 'transfer', $3, $4, '200', 11,
          '2026-02-01T00:01:00Z', 'testnet', NOW())`,
      [
        "0000000000000000000000000000000000000000000000000000000000000000",
        CONTRACT,
        ALICE,
        BOB,
      ],
    );

    const { rows: firstRun } = await client.query(
      `SELECT rows_inserted, rows_updated FROM ohlc.refresh_candles_1m()`,
    );
    // Two new candles → rows_inserted = 2, rows_updated = 0
    expect(Number(firstRun[0].rows_inserted)).toBe(2);
    expect(Number(firstRun[0].rows_updated)).toBe(0);

    // Now insert a transfer in the first minute's bucket (ledger 12).
    await client.query(
      `INSERT INTO wraith."TokenTransfer"
         ("id", "eventId", "txHash", "contractId", "eventType",
          "fromAddress", "toAddress", "amount", "ledger",
          "ledgerClosedAt", "network", "createdAt")
       VALUES
         (3002, 'ohlc-cnt-2', $1, $2, 'transfer', $3, $4, '50', 12,
          '2026-02-01T00:00:30Z', 'testnet', NOW())`,
      [
        "0000000000000000000000000000000000000000000000000000000000000000",
        CONTRACT,
        ALICE,
        BOB,
      ],
    );

    const { rows: secondRun } = await client.query(
      `SELECT rows_inserted, rows_updated FROM ohlc.refresh_candles_1m()`,
    );
    // One existing candle updated, no new candles → rows_inserted = 0, rows_updated = 1
    expect(Number(secondRun[0].rows_inserted)).toBe(0);
    expect(Number(secondRun[0].rows_updated)).toBe(1);
  });
});
