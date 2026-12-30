-- ─── Materialized OHLC Tables (for PostgreSQL without TimescaleDB) ───────────
-- Incremental candle aggregates computed from wraith."TokenTransfer".
-- Prices are recorded as transfer amounts in the token's smallest unit.

CREATE SCHEMA IF NOT EXISTS ohlc;

-- ─── 1-minute OHLC ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ohlc.candles_1m (
  time_bucket        TIMESTAMP NOT NULL,
  contract_id         TEXT NOT NULL,
  open_price          NUMERIC NOT NULL,
  high_price          NUMERIC NOT NULL,
  low_price           NUMERIC NOT NULL,
  close_price         NUMERIC NOT NULL,
  volume              NUMERIC NOT NULL,
  tx_count            INT NOT NULL,
  PRIMARY KEY (time_bucket, contract_id)
);

CREATE INDEX IF NOT EXISTS idx_candles_1m_time ON ohlc.candles_1m (time_bucket DESC);
CREATE INDEX IF NOT EXISTS idx_candles_1m_contract ON ohlc.candles_1m (contract_id, time_bucket DESC);

-- ─── 1-hour OHLC ──────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ohlc.candles_1h (
  time_bucket        TIMESTAMP NOT NULL,
  contract_id         TEXT NOT NULL,
  open_price          NUMERIC NOT NULL,
  high_price          NUMERIC NOT NULL,
  low_price           NUMERIC NOT NULL,
  close_price         NUMERIC NOT NULL,
  volume              NUMERIC NOT NULL,
  tx_count            INT NOT NULL,
  PRIMARY KEY (time_bucket, contract_id)
);

CREATE INDEX IF NOT EXISTS idx_candles_1h_time ON ohlc.candles_1h (time_bucket DESC);
CREATE INDEX IF NOT EXISTS idx_candles_1h_contract ON ohlc.candles_1h (contract_id, time_bucket DESC);

-- ─── 1-day OHLC ───────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ohlc.candles_1d (
  time_bucket        TIMESTAMP NOT NULL,
  contract_id         TEXT NOT NULL,
  open_price          NUMERIC NOT NULL,
  high_price          NUMERIC NOT NULL,
  low_price           NUMERIC NOT NULL,
  close_price         NUMERIC NOT NULL,
  volume              NUMERIC NOT NULL,
  tx_count            INT NOT NULL,
  PRIMARY KEY (time_bucket, contract_id)
);

CREATE INDEX IF NOT EXISTS idx_candles_1d_time ON ohlc.candles_1d (time_bucket DESC);
CREATE INDEX IF NOT EXISTS idx_candles_1d_contract ON ohlc.candles_1d (contract_id, time_bucket DESC);

-- ─── Last Update Tracking ────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ohlc.last_update (
  bucket_size         TEXT PRIMARY KEY,  -- '1m', '1h', '1d'
  last_update         TIMESTAMP NOT NULL,
  last_ledger         INT NOT NULL
);

INSERT INTO ohlc.last_update (bucket_size, last_update, last_ledger)
VALUES ('1m', NOW() - INTERVAL '24 hours', 0),
       ('1h', NOW() - INTERVAL '24 hours', 0),
       ('1d', NOW() - INTERVAL '24 hours', 0)
ON CONFLICT (bucket_size) DO NOTHING;

-- ─── Refresh 1-minute OHLC ────────────────────────────────────────────────────
-- Incrementally computes OHLC from raw transfers since the last processed ledger.
-- Returns genuine counts of (rows_inserted, rows_updated).
CREATE OR REPLACE FUNCTION ohlc.refresh_candles_1m()
RETURNS TABLE(rows_inserted INT, rows_updated INT) AS $$
DECLARE
  v_last_update TIMESTAMP;
  v_last_ledger INT;
  v_new_ledger INT;
  v_rows_ins INT := 0;
  v_rows_upd INT := 0;
BEGIN
  -- Get last update time and ledger watermark
  SELECT last_update, last_ledger INTO v_last_update, v_last_ledger
  FROM ohlc.last_update
  WHERE bucket_size = '1m';

  IF v_last_ledger IS NULL THEN
    v_last_ledger := 0;
  END IF;

  -- Find max ledger processed in the new batch
  SELECT MAX(ledger) INTO v_new_ledger
  FROM wraith."TokenTransfer"
  WHERE ledger > v_last_ledger;

  IF v_new_ledger IS NULL THEN
    RETURN QUERY SELECT 0::INT, 0::INT;
    RETURN;
  END IF;

  -- Compute incremental 1-minute candles from new transfers
  WITH new_candles AS (
    SELECT
      DATE_TRUNC('minute', "ledgerClosedAt") AS time_bucket,
      "contractId" AS contract_id,
      CAST((ARRAY_AGG(CAST("amount" AS NUMERIC) ORDER BY "ledgerClosedAt" ASC, "id" ASC))[1] AS NUMERIC) AS open_price,
      CAST(MAX(CAST("amount" AS NUMERIC)) AS NUMERIC) AS high_price,
      CAST(MIN(CAST("amount" AS NUMERIC)) AS NUMERIC) AS low_price,
      CAST((ARRAY_AGG(CAST("amount" AS NUMERIC) ORDER BY "ledgerClosedAt" DESC, "id" DESC))[1] AS NUMERIC) AS close_price,
      CAST(SUM(CAST("amount" AS NUMERIC)) AS NUMERIC) AS volume,
      COUNT(*)::INT AS tx_count
    FROM wraith."TokenTransfer"
    WHERE ledger > v_last_ledger
      AND "eventType" = 'transfer'
    GROUP BY DATE_TRUNC('minute', "ledgerClosedAt"), "contractId"
  ),
  upserted AS (
    INSERT INTO ohlc.candles_1m (
      time_bucket,
      contract_id,
      open_price,
      high_price,
      low_price,
      close_price,
      volume,
      tx_count
    )
    SELECT
      time_bucket,
      contract_id,
      open_price,
      high_price,
      low_price,
      close_price,
      volume,
      tx_count
    FROM new_candles
    ON CONFLICT (time_bucket, contract_id) DO UPDATE SET
      high_price = GREATEST(ohlc.candles_1m.high_price, EXCLUDED.high_price),
      low_price = LEAST(ohlc.candles_1m.low_price, EXCLUDED.low_price),
      close_price = EXCLUDED.close_price,
      volume = ohlc.candles_1m.volume + EXCLUDED.volume,
      tx_count = ohlc.candles_1m.tx_count + EXCLUDED.tx_count
    RETURNING (xmax::text = '0') AS is_inserted
  )
  SELECT
    COALESCE(COUNT(*) FILTER (WHERE is_inserted), 0)::INT,
    COALESCE(COUNT(*) FILTER (WHERE NOT is_inserted), 0)::INT
  INTO v_rows_ins, v_rows_upd
  FROM upserted;

  -- Update tracking watermark
  UPDATE ohlc.last_update
  SET last_update = NOW(), last_ledger = v_new_ledger
  WHERE bucket_size = '1m';

  RETURN QUERY SELECT v_rows_ins, v_rows_upd;
END;
$$ LANGUAGE plpgsql;

-- ─── Refresh 1-hour OHLC ──────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION ohlc.refresh_candles_1h()
RETURNS TABLE(rows_inserted INT, rows_updated INT) AS $$
DECLARE
  v_last_update TIMESTAMP;
  v_last_ledger INT;
  v_new_ledger INT;
  v_rows_ins INT := 0;
  v_rows_upd INT := 0;
BEGIN
  SELECT last_update, last_ledger INTO v_last_update, v_last_ledger
  FROM ohlc.last_update
  WHERE bucket_size = '1h';

  IF v_last_ledger IS NULL THEN
    v_last_ledger := 0;
  END IF;

  SELECT MAX(ledger) INTO v_new_ledger
  FROM wraith."TokenTransfer"
  WHERE ledger > v_last_ledger;

  IF v_new_ledger IS NULL THEN
    RETURN QUERY SELECT 0::INT, 0::INT;
    RETURN;
  END IF;

  WITH new_candles AS (
    SELECT
      DATE_TRUNC('hour', "ledgerClosedAt") AS time_bucket,
      "contractId" AS contract_id,
      CAST((ARRAY_AGG(CAST("amount" AS NUMERIC) ORDER BY "ledgerClosedAt" ASC, "id" ASC))[1] AS NUMERIC) AS open_price,
      CAST(MAX(CAST("amount" AS NUMERIC)) AS NUMERIC) AS high_price,
      CAST(MIN(CAST("amount" AS NUMERIC)) AS NUMERIC) AS low_price,
      CAST((ARRAY_AGG(CAST("amount" AS NUMERIC) ORDER BY "ledgerClosedAt" DESC, "id" DESC))[1] AS NUMERIC) AS close_price,
      CAST(SUM(CAST("amount" AS NUMERIC)) AS NUMERIC) AS volume,
      COUNT(*)::INT AS tx_count
    FROM wraith."TokenTransfer"
    WHERE ledger > v_last_ledger
      AND "eventType" = 'transfer'
    GROUP BY DATE_TRUNC('hour', "ledgerClosedAt"), "contractId"
  ),
  upserted AS (
    INSERT INTO ohlc.candles_1h (
      time_bucket,
      contract_id,
      open_price,
      high_price,
      low_price,
      close_price,
      volume,
      tx_count
    )
    SELECT
      time_bucket,
      contract_id,
      open_price,
      high_price,
      low_price,
      close_price,
      volume,
      tx_count
    FROM new_candles
    ON CONFLICT (time_bucket, contract_id) DO UPDATE SET
      high_price = GREATEST(ohlc.candles_1h.high_price, EXCLUDED.high_price),
      low_price = LEAST(ohlc.candles_1h.low_price, EXCLUDED.low_price),
      close_price = EXCLUDED.close_price,
      volume = ohlc.candles_1h.volume + EXCLUDED.volume,
      tx_count = ohlc.candles_1h.tx_count + EXCLUDED.tx_count
    RETURNING (xmax::text = '0') AS is_inserted
  )
  SELECT
    COALESCE(COUNT(*) FILTER (WHERE is_inserted), 0)::INT,
    COALESCE(COUNT(*) FILTER (WHERE NOT is_inserted), 0)::INT
  INTO v_rows_ins, v_rows_upd
  FROM upserted;

  UPDATE ohlc.last_update
  SET last_update = NOW(), last_ledger = v_new_ledger
  WHERE bucket_size = '1h';

  RETURN QUERY SELECT v_rows_ins, v_rows_upd;
END;
$$ LANGUAGE plpgsql;

-- ─── Refresh 1-day OHLC ───────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION ohlc.refresh_candles_1d()
RETURNS TABLE(rows_inserted INT, rows_updated INT) AS $$
DECLARE
  v_last_update TIMESTAMP;
  v_last_ledger INT;
  v_new_ledger INT;
  v_rows_ins INT := 0;
  v_rows_upd INT := 0;
BEGIN
  SELECT last_update, last_ledger INTO v_last_update, v_last_ledger
  FROM ohlc.last_update
  WHERE bucket_size = '1d';

  IF v_last_ledger IS NULL THEN
    v_last_ledger := 0;
  END IF;

  SELECT MAX(ledger) INTO v_new_ledger
  FROM wraith."TokenTransfer"
  WHERE ledger > v_last_ledger;

  IF v_new_ledger IS NULL THEN
    RETURN QUERY SELECT 0::INT, 0::INT;
    RETURN;
  END IF;

  WITH new_candles AS (
    SELECT
      DATE_TRUNC('day', "ledgerClosedAt") AS time_bucket,
      "contractId" AS contract_id,
      CAST((ARRAY_AGG(CAST("amount" AS NUMERIC) ORDER BY "ledgerClosedAt" ASC, "id" ASC))[1] AS NUMERIC) AS open_price,
      CAST(MAX(CAST("amount" AS NUMERIC)) AS NUMERIC) AS high_price,
      CAST(MIN(CAST("amount" AS NUMERIC)) AS NUMERIC) AS low_price,
      CAST((ARRAY_AGG(CAST("amount" AS NUMERIC) ORDER BY "ledgerClosedAt" DESC, "id" DESC))[1] AS NUMERIC) AS close_price,
      CAST(SUM(CAST("amount" AS NUMERIC)) AS NUMERIC) AS volume,
      COUNT(*)::INT AS tx_count
    FROM wraith."TokenTransfer"
    WHERE ledger > v_last_ledger
      AND "eventType" = 'transfer'
    GROUP BY DATE_TRUNC('day', "ledgerClosedAt"), "contractId"
  ),
  upserted AS (
    INSERT INTO ohlc.candles_1d (
      time_bucket,
      contract_id,
      open_price,
      high_price,
      low_price,
      close_price,
      volume,
      tx_count
    )
    SELECT
      time_bucket,
      contract_id,
      open_price,
      high_price,
      low_price,
      close_price,
      volume,
      tx_count
    FROM new_candles
    ON CONFLICT (time_bucket, contract_id) DO UPDATE SET
      high_price = GREATEST(ohlc.candles_1d.high_price, EXCLUDED.high_price),
      low_price = LEAST(ohlc.candles_1d.low_price, EXCLUDED.low_price),
      close_price = EXCLUDED.close_price,
      volume = ohlc.candles_1d.volume + EXCLUDED.volume,
      tx_count = ohlc.candles_1d.tx_count + EXCLUDED.tx_count
    RETURNING (xmax::text = '0') AS is_inserted
  )
  SELECT
    COALESCE(COUNT(*) FILTER (WHERE is_inserted), 0)::INT,
    COALESCE(COUNT(*) FILTER (WHERE NOT is_inserted), 0)::INT
  INTO v_rows_ins, v_rows_upd
  FROM upserted;

  UPDATE ohlc.last_update
  SET last_update = NOW(), last_ledger = v_new_ledger
  WHERE bucket_size = '1d';

  RETURN QUERY SELECT v_rows_ins, v_rows_upd;
END;
$$ LANGUAGE plpgsql;
