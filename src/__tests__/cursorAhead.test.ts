/**
 * Cursor-ahead-of-tip detection and reporting (#451).
 *
 * After a testnet reset the network restarts its ledger sequences while the
 * saved cursor stays in the millions, so the loop finds no work, never errors,
 * and reports healthy. The decision is a pure function so it can be tested on
 * its own; the reporting is one assess pass, driven directly with a loop stub
 * and a controllable clock. The repair is deliberately absent — nothing here
 * moves a cursor backwards or deletes rows — and the runbook lives in
 * docs/testnet-reset.md.
 */
import { logger } from "../logger";
import {
  CURSOR_AHEAD_MARGIN_LEDGERS,
  _resetMetrics,
  cursorAheadOfTip,
  indexerCursorAheadLedgers,
  isIndexerCaughtUp,
  registry,
} from "../metrics";
import { CURSOR_AHEAD_LOG_INTERVAL_MS, assessCursorAhead, type LoopState } from "../indexer";

function stubLoop(): Pick<LoopState, "network" | "cursorAheadLoggedAt"> {
  return { network: "testnet", cursorAheadLoggedAt: 0 };
}

async function gaugeValue(network: string): Promise<number | undefined> {
  const metric = await indexerCursorAheadLedgers.get();
  const sample = metric.values.find(
    (v) => (v.labels as Record<string, string | number>).network === network,
  );
  return sample?.value;
}

let errorSpy: jest.SpyInstance;

beforeEach(() => {
  _resetMetrics();
  errorSpy = jest.spyOn(logger, "error").mockImplementation(() => ({} as never));
});

afterEach(() => {
  errorSpy.mockRestore();
});

describe("cursorAheadOfTip", () => {
  it("says ahead for a cursor far above the tip", () => {
    expect(cursorAheadOfTip(5_842_100, 1_024)).toBe(true);
  });

  it("does not say ahead for a cursor a few ledgers above the tip", () => {
    // The loop deliberately sits TIP_LAG behind and two RPC nodes can briefly
    // disagree; a handful of ledgers is normal background noise, not a reset.
    expect(cursorAheadOfTip(1_034, 1_024)).toBe(false);
    expect(cursorAheadOfTip(1_024 + CURSOR_AHEAD_MARGIN_LEDGERS, 1_024)).toBe(false);
    expect(cursorAheadOfTip(1_024 + CURSOR_AHEAD_MARGIN_LEDGERS + 1, 1_024)).toBe(true);
  });

  it("does not say ahead for a caught-up or lagging cursor", () => {
    expect(cursorAheadOfTip(1_022, 1_024)).toBe(false);
    expect(cursorAheadOfTip(1_000, 1_024)).toBe(false);
  });

  it("does not say ahead when either number is missing", () => {
    expect(cursorAheadOfTip(null, 1_024)).toBe(false);
    expect(cursorAheadOfTip(5_842_100, null)).toBe(false);
  });

  it("honours an explicit margin", () => {
    expect(cursorAheadOfTip(1_030, 1_024, 100)).toBe(false);
    expect(cursorAheadOfTip(1_130, 1_024, 100)).toBe(true);
  });
});

describe("isIndexerCaughtUp", () => {
  it("treats a negative lag as not caught up", () => {
    expect(isIndexerCaughtUp(1_024, 5_842_100, 2)).toBe(false);
  });

  it("accepts a cursor within the tolerated lag", () => {
    expect(isIndexerCaughtUp(1_024, 1_022, 2)).toBe(true);
    expect(isIndexerCaughtUp(1_024, 1_000, 2)).toBe(false);
  });

  it("treats a missing cursor or tip as unknown, not caught up", () => {
    expect(isIndexerCaughtUp(1_024, null, 2)).toBe(false);
    expect(isIndexerCaughtUp(null, 1_000, 2)).toBe(false);
  });
});

describe("assessCursorAhead", () => {
  const T0 = 1_700_000_000_000;

  it("sets the gauge to the distance above the tip and logs one error", async () => {
    const loop = stubLoop();

    expect(assessCursorAhead(loop, 5_842_100, 1_024, T0)).toBe(true);

    expect(await gaugeValue("testnet")).toBe(5_842_100 - 1_024);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const line = errorSpy.mock.calls[0];
    expect(line[0]).toBe("indexer.cursor_ahead");
    expect(line[1]).toMatchObject({
      network: "testnet",
      cursorLedger: 5_842_100,
      tipLedger: 1_024,
      aheadLedgers: 5_842_100 - 1_024,
    });
    expect(JSON.stringify(line)).not.toMatch(/\b\d{11}\b/);
  });

  it("does not log on every pass while the state persists", async () => {
    const loop = stubLoop();

    assessCursorAhead(loop, 5_842_100, 1_024, T0);
    for (let seconds = 1; seconds <= 60; seconds++) {
      assessCursorAhead(loop, 5_842_100, 1_024, T0 + seconds * 1000);
    }

    // One line for the whole minute, not one per poll.
    expect(errorSpy).toHaveBeenCalledTimes(1);
    // The gauge keeps reporting on every pass regardless.
    expect(await gaugeValue("testnet")).toBe(5_842_100 - 1_024);
  });

  it("repeats the error only after the interval has elapsed", () => {
    const loop = stubLoop();

    assessCursorAhead(loop, 5_842_100, 1_024, T0);
    assessCursorAhead(loop, 5_842_100, 1_024, T0 + CURSOR_AHEAD_LOG_INTERVAL_MS - 1);
    expect(errorSpy).toHaveBeenCalledTimes(1);

    assessCursorAhead(loop, 5_842_100, 1_024, T0 + CURSOR_AHEAD_LOG_INTERVAL_MS);
    expect(errorSpy).toHaveBeenCalledTimes(2);
  });

  it("returns the gauge to zero when the state clears, and reports a fresh occurrence at once", async () => {
    const loop = stubLoop();

    assessCursorAhead(loop, 5_842_100, 1_024, T0);
    expect(await gaugeValue("testnet")).toBe(5_842_100 - 1_024);

    // The chain caught up past the cursor: normal running again.
    expect(assessCursorAhead(loop, 1_020, 1_024, T0 + 1000)).toBe(false);
    expect(await gaugeValue("testnet")).toBe(0);

    // A new displacement logs immediately, not after the previous interval.
    assessCursorAhead(loop, 900_000, 1_024, T0 + 2000);
    expect(errorSpy).toHaveBeenCalledTimes(2);
    expect(await gaugeValue("testnet")).toBe(900_000 - 1_024);
  });

  it("never moves the cursor: assessment reports and leaves the numbers alone", () => {
    const loop = stubLoop();
    let cursor = 5_842_100;
    const before = cursor;

    assessCursorAhead(loop, cursor, 1_024, T0);
    assessCursorAhead(loop, cursor, 1_024, T0 + 1000);
    assessCursorAhead(loop, cursor, 1_500, T0 + 2000);

    expect(cursor).toBe(before);
    expect(cursor).toBe(5_842_100);
  });

  it("exports the gauge through the registry under its documented name", async () => {
    const loop = stubLoop();
    assessCursorAhead(loop, 5_842_100, 1_024, T0);

    const text = await registry.metrics();
    expect(text).toContain("# TYPE indexer_cursor_ahead_ledgers gauge");
    expect(text).toContain(`indexer_cursor_ahead_ledgers{network="testnet"} ${5_842_100 - 1_024}`);
  });
});
