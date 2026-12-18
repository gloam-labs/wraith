/**
 * OHLC aggregates integration tests against PostgreSQL (#439).
 *
 * Verifies that sql/001_ohlc_aggregates.sql applies cleanly to PostgreSQL,
 * that refresh_candles_*() correctly computes open, high, low, close, volume, and tx_count,
 * that open and low are not swapped,
 * and that subsequent refreshes update existing candles without duplicating rows.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { StrKey } from "@stellar/stellar-sdk";
import { prisma } from "../../src/db";

const CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 43));

function address(n: number): string {
  const seed = Buffer.alloc(32);
  seed.writeUInt32BE(n, 0);
  return StrKey.encodeEd25519PublicKey(seed);
}

const ALICE = address(43901);
const BOB = address(43902);

function splitSqlStatements(sqlText: string): string[] {
  const statements: string[] = [];
  let current: string[] = [];
  let inDollarQuote = false;
  let inSingleQuote = false;
  let inLineComment = false;
  let inBlockComment = false;
  let i = 0;
  const n = sqlText.length;

  while (i < n) {
    if (!inDollarQuote && !inSingleQuote) {
      if (!inLineComment && !inBlockComment) {
        if (sqlText.slice(i, i + 2) === "--") {
          inLineComment = true;
          current.push(sqlText.slice(i, i + 2));
          i += 2;
          continue;
        } else if (sqlText.slice(i, i + 2) === "/*") {
          inBlockComment = true;
          current.push(sqlText.slice(i, i + 2));
          i += 2;
          continue;
        }
      } else if (inLineComment) {
        if (sqlText[i] === "\n") {
          inLineComment = false;
        }
        current.push(sqlText[i]);
        i += 1;
        continue;
      } else if (inBlockComment) {
        if (sqlText.slice(i, i + 2) === "*/") {
          inBlockComment = false;
          current.push(sqlText.slice(i, i + 2));
          i += 2;
          continue;
        }
        current.push(sqlText[i]);
        i += 1;
        continue;
      }
    }

    if (!inSingleQuote && !inLineComment && !inBlockComment) {
      if (sqlText.slice(i, i + 2) === "$$") {
        inDollarQuote = !inDollarQuote;
        current.push(sqlText.slice(i, i + 2));
        i += 2;
        continue;
      }
    }

    if (!inDollarQuote && !inLineComment && !inBlockComment) {
      if (sqlText[i] === "'") {
        if (i + 1 < n && sqlText[i + 1] === "'") {
          current.push("''");
          i += 2;
          continue;
        }
        inSingleQuote = !inSingleQuote;
        current.push("'");
        i += 1;
        continue;
      }
    }

    if (
      sqlText[i] === ";" &&
      !inDollarQuote &&
      !inSingleQuote &&
      !inLineComment &&
      !inBlockComment
    ) {
      const stmt = current.join("").trim();
      if (stmt) {
        statements.push(stmt);
      }
      current = [];
      i += 1;
      continue;
    }

    current.push(sqlText[i]);
    i += 1;
  }

  const remainder = current.join("").trim();
  if (remainder) {
    statements.push(remainder);
  }
  return statements;
}

describe("OHLC aggregate tables and refresh functions", () => {
  beforeAll(async () => {
    // Read and apply sql/001_ohlc_aggregates.sql
    const sqlPath = resolve(__dirname, "../../sql/001_ohlc_aggregates.sql");
    const sqlContent = readFileSync(sqlPath, "utf8");
    const statements = splitSqlStatements(sqlContent);
    for (const statement of statements) {
      await prisma.$executeRawUnsafe(statement);
    }

    // Clean up test data
    await prisma.tokenTransfer.deleteMany({
      where: { contractId: CONTRACT },
    });
    await prisma.$executeRawUnsafe(`DELETE FROM ohlc.candles_1m WHERE contract_id = $1`, CONTRACT);
    await prisma.$executeRawUnsafe(`DELETE FROM ohlc.candles_1h WHERE contract_id = $1`, CONTRACT);
    await prisma.$executeRawUnsafe(`DELETE FROM ohlc.candles_1d WHERE contract_id = $1`, CONTRACT);
  });

  afterAll(async () => {
    await prisma.tokenTransfer.deleteMany({
      where: { contractId: CONTRACT },
    });
    await prisma.$executeRawUnsafe(`DELETE FROM ohlc.candles_1m WHERE contract_id = $1`, CONTRACT);
    await prisma.$executeRawUnsafe(`DELETE FROM ohlc.candles_1h WHERE contract_id = $1`, CONTRACT);
    await prisma.$executeRawUnsafe(`DELETE FROM ohlc.candles_1d WHERE contract_id = $1`, CONTRACT);
  });

  it("calculates open, high, low, close with open != low (no open/low swap)", async () => {
    // Bucket time: 2026-01-01T12:00:00.000Z
    const baseTime = new Date("2026-01-01T12:00:10.000Z");
    const time2 = new Date("2026-01-01T12:00:20.000Z");
    const time3 = new Date("2026-01-01T12:00:30.000Z");
    const time4 = new Date("2026-01-01T12:00:40.000Z");

    // Sequence of 4 transfers within the same 1m bucket:
    // 1. amount = 500 (Open)
    // 2. amount = 1000 (High)
    // 3. amount = 200 (Low)
    // 4. amount = 700 (Close)
    // Total Volume = 500 + 1000 + 200 + 700 = 2400
    // Tx count = 4
    await prisma.tokenTransfer.createMany({
      data: [
        {
          contractId: CONTRACT,
          eventType: "transfer",
          fromAddress: ALICE,
          toAddress: BOB,
          amount: "500",
          ledger: 10001,
          ledgerClosedAt: baseTime,
          txHash: "tx-439-1",
          eventId: "evt-439-1",
        },
        {
          contractId: CONTRACT,
          eventType: "transfer",
          fromAddress: ALICE,
          toAddress: BOB,
          amount: "1000",
          ledger: 10002,
          ledgerClosedAt: time2,
          txHash: "tx-439-2",
          eventId: "evt-439-2",
        },
        {
          contractId: CONTRACT,
          eventType: "transfer",
          fromAddress: ALICE,
          toAddress: BOB,
          amount: "200",
          ledger: 10003,
          ledgerClosedAt: time3,
          txHash: "tx-439-3",
          eventId: "evt-439-3",
        },
        {
          contractId: CONTRACT,
          eventType: "transfer",
          fromAddress: ALICE,
          toAddress: BOB,
          amount: "700",
          ledger: 10004,
          ledgerClosedAt: time4,
          txHash: "tx-439-4",
          eventId: "evt-439-4",
        },
      ],
    });

    // Execute refreshes
    const res1m: Array<{ rows_inserted: bigint; rows_updated: bigint }> =
      await prisma.$queryRawUnsafe(`SELECT * FROM ohlc.refresh_candles_1m()`);
    const res1h: Array<{ rows_inserted: bigint; rows_updated: bigint }> =
      await prisma.$queryRawUnsafe(`SELECT * FROM ohlc.refresh_candles_1h()`);
    const res1d: Array<{ rows_inserted: bigint; rows_updated: bigint }> =
      await prisma.$queryRawUnsafe(`SELECT * FROM ohlc.refresh_candles_1d()`);

    expect(Number(res1m[0].rows_inserted)).toBeGreaterThanOrEqual(1);
    expect(Number(res1h[0].rows_inserted)).toBeGreaterThanOrEqual(1);
    expect(Number(res1d[0].rows_inserted)).toBeGreaterThanOrEqual(1);

    // Verify 1m candle
    const candles1m: Array<{
      time_bucket: Date;
      contract_id: string;
      open_price: string;
      high_price: string;
      low_price: string;
      close_price: string;
      volume: string;
      tx_count: bigint;
    }> = await prisma.$queryRawUnsafe(
      `SELECT time_bucket, contract_id, open_price::text, high_price::text, low_price::text, close_price::text, volume::text, tx_count FROM ohlc.candles_1m WHERE contract_id = $1`,
      CONTRACT
    );

    expect(candles1m).toHaveLength(1);
    const candle = candles1m[0];

    // Confirm open and low are NOT swapped:
    // Open must be 500, Low must be 200, High must be 1000, Close must be 700
    expect(candle.open_price).toBe("500");
    expect(candle.high_price).toBe("1000");
    expect(candle.low_price).toBe("200");
    expect(candle.close_price).toBe("700");
    expect(candle.volume).toBe("2400");
    expect(Number(candle.tx_count)).toBe(4);

    // Second refresh with no new transfers should insert 0 and update 0
    const secondRes: Array<{ rows_inserted: bigint; rows_updated: bigint }> =
      await prisma.$queryRawUnsafe(`SELECT * FROM ohlc.refresh_candles_1m()`);
    expect(Number(secondRes[0].rows_inserted)).toBe(0);
    expect(Number(secondRes[0].rows_updated)).toBe(0);

    // Adding a transfer in a later ledger for the existing bucket updates candle
    const time5 = new Date("2026-01-01T12:00:50.000Z");
    await prisma.tokenTransfer.create({
      data: {
        contractId: CONTRACT,
        eventType: "transfer",
        fromAddress: ALICE,
        toAddress: BOB,
        amount: "1500", // New high and new close
        ledger: 10005,
        ledgerClosedAt: time5,
        txHash: "tx-439-5",
        eventId: "evt-439-5",
      },
    });

    const updateRes: Array<{ rows_inserted: bigint; rows_updated: bigint }> =
      await prisma.$queryRawUnsafe(`SELECT * FROM ohlc.refresh_candles_1m()`);
    expect(Number(updateRes[0].rows_updated)).toBeGreaterThanOrEqual(1);

    const updatedCandles: Array<{
      open_price: string;
      high_price: string;
      low_price: string;
      close_price: string;
      volume: string;
      tx_count: bigint;
    }> = await prisma.$queryRawUnsafe(
      `SELECT open_price::text, high_price::text, low_price::text, close_price::text, volume::text, tx_count FROM ohlc.candles_1m WHERE contract_id = $1`,
      CONTRACT
    );

    expect(updatedCandles).toHaveLength(1);
    expect(updatedCandles[0].open_price).toBe("500"); // Open stays 500
    expect(updatedCandles[0].high_price).toBe("1500"); // High updated to 1500
    expect(updatedCandles[0].low_price).toBe("200"); // Low stays 200
    expect(updatedCandles[0].close_price).toBe("1500"); // Close updated to 1500
    expect(updatedCandles[0].volume).toBe("3900"); // 2400 + 1500
    expect(Number(updatedCandles[0].tx_count)).toBe(5);
  });
});
