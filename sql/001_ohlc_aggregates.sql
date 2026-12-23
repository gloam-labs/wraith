-- ─── Materialized OHLC Tables ────────────────────────────────────────────────
-- Plain Postgres (no TimescaleDB required).
--
-- Apply with:
--   psql -d wraith -f sql/001_ohlc_aggregates.sql
--
-- Safe to run more than once: CREATE IF NOT EXISTS and CREATE OR REPLACE
-- ensure a second application is a no-op.
--
-- What the values mean
-- --------------------
-- open_price, high_price, low_price and close_price hold transfer *amounts*
-- in the token's smallest unit (stroops for Stellar assets), not prices.
-- "Open" is the first amount transferred in the bucket; "close" is the last.
-- There is no price in this data.

CREATE SCHEMA IF NOT EXISTS ohlc;

-- ─── 1-minute OHLC ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ohlc.candles_1m (
  time_bucket        TIMESTAMP NOT NULL,
  contract_id        TEXT NOT NULL,
  open_price         NUMERIC NOT NULL,
  high_price         NUMERIC NOT NULL,
  low_price          NUMERIC NOT NULL,
  close_price        NUMERIC NOT NULL,
  volume             NUMERIC NOT NULL,
  tx_count           INT NOT NULL,
  PRIMARY KEY (time_bucket, contract_id)
);

CREATE INDEX IF NOT EXISTS idx_candles_1m_time ON ohlc.candles_1m (time_bucket DESC);
CREATE INDEX IF NOT EXISTS idx_candles_1m_contract ON ohlc.candles_1m (contract_id, time_bucket DESC);

-- ─── 1-hour OHLC ──────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ohlc.candles_1h (
  time_bucket        TIMESTAMP NOT NULL,
  contract_id        TEXT NOT NULL,
  open_price         NUMERIC NOT NULL,
  high_price         NUMERIC NOT NULL,
  low_price          NUMERIC NOT NULL,
  close_price        NUMERIC NOT NULL,
  volume             NUMERIC NOT NULL,
  tx_count           INT NOT NULL,
  PRIMARY KEY (time_bucket, contract_id)
);

CREATE INDEX IF NOT EXISTS idx_candles_1h_time ON ohlc.candles_1h (time_bucket DESC);
CREATE INDEX IF NOT EXISTS idx_candles_1h_contract ON ohlc.candles_1h (contract_id, time_bucket DESC);

-- ─── 1-day OHLC ───────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ohlc.candles_1d (
  time_bucket        TIMESTAMP NOT NULL,
  contract_id        TEXT NOT NULL,
  open_price         NUMERIC NOT NULL,
  high_price         NUMERIC NOT NULL,
  low_price          NUMERIC NOT NULL,
  close_price        NUMERIC NOT NULL,
  volume             NUMERIC NOT NULL,
  tx_count           INT NOT NULL,
  PRIMARY KEY (time_bucket, contract_id)
);

CREATE INDEX IF NOT EXISTS idx_candles_1d_time ON ohlc.candles_1d (time_bucket DESC);
CREATE INDEX IF NOT EXISTS idx_candles_1d_contract ON ohlc.candles_1d (contract_id, time_bucket DESC);

-- ─── Last Update Tracking ────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ohlc.last_update (
  bucket_size        TEXT PRIMARY KEY,  -- '1m', '1h', '1d'
  last_update        TIMESTAMP NOT NULL,
  last_ledger        INT NOT NULL
);

INSERT INTO ohlc.last_update (bucket_size, last_update, last_ledger)
VALUES ('1m', NOW() - INTERVAL '24 hours', 0),
       ('1h', NOW() - INTERVAL '24 hours', 0),
       ('1d', NOW() - INTERVAL '24 hours', 0)
ON CONFLICT (bucket_size) DO NOTHING;

-- ─── Refresh 1-minute OHLC ────────────────────────────────────────────────────
-- Incrementally computes OHLC from raw transfers since the last run.
-- Returns rows_inserted (new candles) and rows_updated (existing candles that
-- gained new transfers).  GET DIAGNOSTICS counts both inserts and upserted
-- rows from the single INSERT … ON CONFLICT statement; rows_updated counts the
-- ON CONFLICT DO UPDATE branch.
CREATE OR REPLACE FUNCTION ohlc.refresh_candles_1m()
RETURNS TABLE(rows_inserted INT, rows_updated INT) AS $$
DECLARE
  v_last_ledger  INT;
  v_new_ledger   INT;
  v_total        INT := 0;
  v_before       INT := 0;
BEGIN
  SELECT last_ledger INTO v_last_ledger
  FROM ohlc.last_update
  WHERE bucket_size = '1m';

  SELECT MAX(ledger) INTO v_new_ledger
  FROM wraith."TokenTransfer"
  WHERE ledger > v_last_ledger;

  IF v_new_ledger IS NULL THEN
    RETURN QUERY SELECT 0::INT, 0::INT;
    RETURN;
  END IF;

  -- Count candles that already exist for the affected buckets, so we can
  -- compute inserts vs updates after the upsert.
  SELECT COUNT(*)::INT INTO v_before
  FROM ohlc.candles_1m
  WHERE (time_bucket, contract_id) IN (
    SELECT DATE_TRUNC('minute', "ledgerClosedAt"), "contractId"
    FROM wraith."TokenTransfer"
    WHERE ledger > v_last_ledger AND "eventType" = 'transfer'
    GROUP BY 1, 2
  );

  INSERT INTO ohlc.candles_1m (
    time_bucket, contract_id,
    open_price, high_price, low_price, close_price,
    volume, tx_count
  )
  SELECT
    DATE_TRUNC('minute', "ledgerClosedAt")                                     AS time_bucket,
    "contractId"                                                                AS contract_id,
    -- open: the amount from the earliest transfer in the bucket
    CAST(
      (ARRAY_AGG(CAST("amount" AS NUMERIC) ORDER BY "ledgerClosedAt" ASC))[1]
      AS NUMERIC)                                                               AS open_price,
    CAST(MAX(CAST("amount" AS NUMERIC)) AS NUMERIC)                            AS high_price,
    CAST(MIN(CAST("amount" AS NUMERIC)) AS NUMERIC)                            AS low_price,
    -- close: the amount from the latest transfer in the bucket
    CAST(
      (ARRAY_AGG(CAST("amount" AS NUMERIC) ORDER BY "ledgerClosedAt" DESC))[1]
      AS NUMERIC)                                                               AS close_price,
    CAST(SUM(CAST("amount" AS NUMERIC)) AS NUMERIC)                            AS volume,
    COUNT(*)::INT                                                               AS tx_count
  FROM wraith."TokenTransfer"
  WHERE ledger > v_last_ledger
    AND "eventType" = 'transfer'
  GROUP BY DATE_TRUNC('minute', "ledgerClosedAt"), "contractId"
  ON CONFLICT (time_bucket, contract_id) DO UPDATE SET
    open_price  = EXCLUDED.open_price,
    high_price  = GREATEST(ohlc.candles_1m.high_price, EXCLUDED.high_price),
    low_price   = LEAST(ohlc.candles_1m.low_price, EXCLUDED.low_price),
    close_price = EXCLUDED.close_price,
    volume      = ohlc.candles_1m.volume + EXCLUDED.volume,
    tx_count    = ohlc.candles_1m.tx_count + EXCLUDED.tx_count;

  GET DIAGNOSTICS v_total = ROW_COUNT;

  UPDATE ohlc.last_update
  SET last_update = NOW(), last_ledger = v_new_ledger
  WHERE bucket_size = '1m';

  RETURN QUERY SELECT (v_total - v_before)::INT, v_before::INT;
END;
$$ LANGUAGE plpgsql;

-- ─── Refresh 1-hour OHLC ──────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION ohlc.refresh_candles_1h()
RETURNS TABLE(rows_inserted INT, rows_updated INT) AS $$
DECLARE
  v_last_ledger  INT;
  v_new_ledger   INT;
  v_total        INT := 0;
  v_before       INT := 0;
BEGIN
  SELECT last_ledger INTO v_last_ledger
  FROM ohlc.last_update
  WHERE bucket_size = '1h';

  SELECT MAX(ledger) INTO v_new_ledger
  FROM wraith."TokenTransfer"
  WHERE ledger > v_last_ledger;

  IF v_new_ledger IS NULL THEN
    RETURN QUERY SELECT 0::INT, 0::INT;
    RETURN;
  END IF;

  SELECT COUNT(*)::INT INTO v_before
  FROM ohlc.candles_1h
  WHERE (time_bucket, contract_id) IN (
    SELECT DATE_TRUNC('hour', "ledgerClosedAt"), "contractId"
    FROM wraith."TokenTransfer"
    WHERE ledger > v_last_ledger AND "eventType" = 'transfer'
    GROUP BY 1, 2
  );

  INSERT INTO ohlc.candles_1h (
    time_bucket, contract_id,
    open_price, high_price, low_price, close_price,
    volume, tx_count
  )
  SELECT
    DATE_TRUNC('hour', "ledgerClosedAt")                                       AS time_bucket,
    "contractId"                                                                AS contract_id,
    CAST(
      (ARRAY_AGG(CAST("amount" AS NUMERIC) ORDER BY "ledgerClosedAt" ASC))[1]
      AS NUMERIC)                                                               AS open_price,
    CAST(MAX(CAST("amount" AS NUMERIC)) AS NUMERIC)                            AS high_price,
    CAST(MIN(CAST("amount" AS NUMERIC)) AS NUMERIC)                            AS low_price,
    CAST(
      (ARRAY_AGG(CAST("amount" AS NUMERIC) ORDER BY "ledgerClosedAt" DESC))[1]
      AS NUMERIC)                                                               AS close_price,
    CAST(SUM(CAST("amount" AS NUMERIC)) AS NUMERIC)                            AS volume,
    COUNT(*)::INT                                                               AS tx_count
  FROM wraith."TokenTransfer"
  WHERE ledger > v_last_ledger
    AND "eventType" = 'transfer'
  GROUP BY DATE_TRUNC('hour', "ledgerClosedAt"), "contractId"
  ON CONFLICT (time_bucket, contract_id) DO UPDATE SET
    open_price  = EXCLUDED.open_price,
    high_price  = GREATEST(ohlc.candles_1h.high_price, EXCLUDED.high_price),
    low_price   = LEAST(ohlc.candles_1h.low_price, EXCLUDED.low_price),
    close_price = EXCLUDED.close_price,
    volume      = ohlc.candles_1h.volume + EXCLUDED.volume,
    tx_count    = ohlc.candles_1h.tx_count + EXCLUDED.tx_count;

  GET DIAGNOSTICS v_total = ROW_COUNT;

  UPDATE ohlc.last_update
  SET last_update = NOW(), last_ledger = v_new_ledger
  WHERE bucket_size = '1h';

  RETURN QUERY SELECT (v_total - v_before)::INT, v_before::INT;
END;
$$ LANGUAGE plpgsql;

-- ─── Refresh 1-day OHLC ───────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION ohlc.refresh_candles_1d()
RETURNS TABLE(rows_inserted INT, rows_updated INT) AS $$
DECLARE
  v_last_ledger  INT;
  v_new_ledger   INT;
  v_total        INT := 0;
  v_before       INT := 0;
BEGIN
  SELECT last_ledger INTO v_last_ledger
  FROM ohlc.last_update
  WHERE bucket_size = '1d';

  SELECT MAX(ledger) INTO v_new_ledger
  FROM wraith."TokenTransfer"
  WHERE ledger > v_last_ledger;

  IF v_new_ledger IS NULL THEN
    RETURN QUERY SELECT 0::INT, 0::INT;
    RETURN;
  END IF;

  SELECT COUNT(*)::INT INTO v_before
  FROM ohlc.candles_1d
  WHERE (time_bucket, contract_id) IN (
    SELECT DATE_TRUNC('day', "ledgerClosedAt"), "contractId"
    FROM wraith."TokenTransfer"
    WHERE ledger > v_last_ledger AND "eventType" = 'transfer'
    GROUP BY 1, 2
  );

  INSERT INTO ohlc.candles_1d (
    time_bucket, contract_id,
    open_price, high_price, low_price, close_price,
    volume, tx_count
  )
  SELECT
    DATE_TRUNC('day', "ledgerClosedAt")                                        AS time_bucket,
    "contractId"                                                                AS contract_id,
    CAST(
      (ARRAY_AGG(CAST("amount" AS NUMERIC) ORDER BY "ledgerClosedAt" ASC))[1]
      AS NUMERIC)                                                               AS open_price,
    CAST(MAX(CAST("amount" AS NUMERIC)) AS NUMERIC)                            AS high_price,
    CAST(MIN(CAST("amount" AS NUMERIC)) AS NUMERIC)                            AS low_price,
    CAST(
      (ARRAY_AGG(CAST("amount" AS NUMERIC) ORDER BY "ledgerClosedAt" DESC))[1]
      AS NUMERIC)                                                               AS close_price,
    CAST(SUM(CAST("amount" AS NUMERIC)) AS NUMERIC)                            AS volume,
    COUNT(*)::INT                                                               AS tx_count
  FROM wraith."TokenTransfer"
  WHERE ledger > v_last_ledger
    AND "eventType" = 'transfer'
  GROUP BY DATE_TRUNC('day', "ledgerClosedAt"), "contractId"
  ON CONFLICT (time_bucket, contract_id) DO UPDATE SET
    open_price  = EXCLUDED.open_price,
    high_price  = GREATEST(ohlc.candles_1d.high_price, EXCLUDED.high_price),
    low_price   = LEAST(ohlc.candles_1d.low_price, EXCLUDED.low_price),
    close_price = EXCLUDED.close_price,
    volume      = ohlc.candles_1d.volume + EXCLUDED.volume,
    tx_count    = ohlc.candles_1d.tx_count + EXCLUDED.tx_count;

  GET DIAGNOSTICS v_total = ROW_COUNT;

  UPDATE ohlc.last_update
  SET last_update = NOW(), last_ledger = v_new_ledger
  WHERE bucket_size = '1d';

  RETURN QUERY SELECT (v_total - v_before)::INT, v_before::INT;
END;
$$ LANGUAGE plpgsql;
