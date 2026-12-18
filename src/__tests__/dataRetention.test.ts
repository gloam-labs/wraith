import {
  startDataRetentionJob,
  runDataRetentionJob,
  pruneNetworkDataRetention,
  DEFAULT_RETENTION_BATCH_SIZE,
  DEFAULT_DATA_RETENTION_INTERVAL_MS,
  _isDataRetentionJobRunning,
} from "../jobs/dataRetention";
import {
  resolveRetentionDays,
  pruneTableBatch,
  pruneOldTransfers,
  PRUNED_TABLES,
  prisma,
} from "../db";
import {
  recordRetentionPruned,
  recordRetentionSuccess,
  renderMetrics,
  retentionPrunedRowsTotal,
  retentionLastSuccessSeconds,
} from "../metrics";
import * as networkMod from "../network";

jest.mock("../db", () => {
  const actual = jest.requireActual("../db");
  return {
    ...actual,
    prisma: {
      transfer: { findMany: jest.fn(), deleteMany: jest.fn() },
      hostFnLog: { findMany: jest.fn(), deleteMany: jest.fn() },
      lpShareTransfer: { findMany: jest.fn(), deleteMany: jest.fn() },
      $executeRaw: jest.fn(),
      $queryRaw: jest.fn(),
    },
    pruneTableBatch: jest.fn(),
  };
});

describe("Data retention job and decoupled pruning (#373)", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...originalEnv };
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  describe("resolveRetentionDays", () => {
    it("returns 30 as default when unset or empty", () => {
      delete process.env.RETENTION_DAYS;
      expect(resolveRetentionDays()).toBe(30);
      expect(resolveRetentionDays("")).toBe(30);
    });

    it("parses valid positive integer", () => {
      expect(resolveRetentionDays("14")).toBe(14);
      expect(resolveRetentionDays("90")).toBe(90);
    });

    it("falls back to 30 and logs warning for negative, zero, or non-integer input", () => {
      const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});

      expect(resolveRetentionDays("-5")).toBe(30);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Invalid RETENTION_DAYS "-5"')
      );

      warnSpy.mockClear();
      expect(resolveRetentionDays("0")).toBe(30);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Invalid RETENTION_DAYS "0"')
      );

      warnSpy.mockClear();
      expect(resolveRetentionDays("not-a-number")).toBe(30);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Invalid RETENTION_DAYS "not-a-number"')
      );

      warnSpy.mockRestore();
    });
  });

  describe("pruneNetworkDataRetention", () => {
    beforeEach(() => {
      (pruneTableBatch as jest.Mock).mockResolvedValue(0);
    });

    it("sweeps all PRUNED_TABLES for the specified network", async () => {
      const result = await pruneNetworkDataRetention("testnet", {
        retentionDays: 15,
        pauseMs: 0,
      });

      expect(result.network).toBe("testnet");
      expect(result.success).toBe(true);
      expect(result.totalDeleted).toBe(0);
      expect(pruneTableBatch).toHaveBeenCalledTimes(PRUNED_TABLES.length);

      for (const table of PRUNED_TABLES) {
        expect(pruneTableBatch).toHaveBeenCalledWith(
          table,
          "testnet",
          expect.any(Date),
          DEFAULT_RETENTION_BATCH_SIZE
        );
      }
    });

    it("batches deletes when table returns full batchSize", async () => {
      // First call returns full batch (5000), second returns 1200 (terminal)
      (pruneTableBatch as jest.Mock)
        .mockResolvedValueOnce(5000)
        .mockResolvedValueOnce(1200)
        .mockResolvedValue(0);

      const result = await pruneNetworkDataRetention("testnet", {
        batchSize: 5000,
        pauseMs: 0,
      });

      expect(result.deleted.transfers).toBe(6200);
      expect(result.totalDeleted).toBe(6200);
    });

    it("respects time budget and stops sweep when time budget is exceeded", async () => {
      let callCount = 0;
      (pruneTableBatch as jest.Mock).mockImplementation(async () => {
        callCount++;
        // Simulate delay
        await new Promise((r) => setTimeout(r, 20));
        return 5000;
      });

      const result = await pruneNetworkDataRetention("testnet", {
        timeBudgetMs: 30,
        pauseMs: 0,
      });

      expect(result.timeBudgetExceeded).toBe(true);
      expect(callCount).toBeGreaterThan(0);
    });
  });

  describe("runDataRetentionJob", () => {
    it("runs across multiple enabled networks and provides fault isolation", async () => {
      jest.spyOn(networkMod, "enabledNetworks").mockReturnValue(["testnet", "mainnet"]);

      (pruneTableBatch as jest.Mock).mockImplementation(
        async (table: string, network: string) => {
          if (network === "testnet") {
            return 100;
          }
          if (network === "mainnet") {
            throw new Error("Simulated database timeout on mainnet");
          }
          return 0;
        }
      );

      const errSpy = jest.spyOn(console, "error").mockImplementation(() => {});

      const result = await runDataRetentionJob({ pauseMs: 0 });

      expect(result.networks["testnet"].success).toBe(true);
      expect(result.networks["testnet"].totalDeleted).toBe(400); // 100 * 4 tables

      expect(result.networks["mainnet"].success).toBe(false);
      expect(result.networks["mainnet"].totalDeleted).toBe(0);
      expect(result.networks["mainnet"].error).toBeDefined();

      expect(errSpy).toHaveBeenCalledWith(
        "[dataRetention/mainnet] Retention prune failed:",
        expect.any(Error)
      );

      errSpy.mockRestore();
    });
  });

  describe("startDataRetentionJob", () => {
    beforeEach(() => {
      jest.useFakeTimers();
      (pruneTableBatch as jest.Mock).mockResolvedValue(0);
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it("returns null timer when interval is disabled (<= 0 or invalid)", () => {
      const h1 = startDataRetentionJob({ intervalMs: 0 });
      expect(h1.timer).toBeNull();

      const h2 = startDataRetentionJob({ intervalMs: -100 });
      expect(h2.timer).toBeNull();

      process.env.DATA_RETENTION_INTERVAL_MS = "invalid";
      const h3 = startDataRetentionJob();
      expect(h3.timer).toBeNull();
    });

    it("runs an immediate sweep and starts interval timer", async () => {
      const handle = startDataRetentionJob({ intervalMs: 3600000, pauseMs: 0 });
      expect(handle.timer).not.toBeNull();

      // Initial unawaited sweep fired
      expect(pruneTableBatch).toHaveBeenCalled();

      handle.stop();
    });

    it("enforces concurrency guard so two sweeps never overlap", async () => {
      let isBlocked = true;
      (pruneTableBatch as jest.Mock).mockImplementation(
        () =>
          new Promise<number>((resolve) => {
            const check = () => {
              if (!isBlocked) {
                resolve(0);
              } else {
                setTimeout(check, 10);
              }
            };
            check();
          })
      );

      const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});

      const handle = startDataRetentionJob({ intervalMs: 1000, pauseMs: 0 });

      // First sweep is running
      expect(_isDataRetentionJobRunning()).toBe(true);

      // Advance timer by 1000ms to trigger next interval tick while previous is running
      jest.advanceTimersByTime(1000);

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("previous sweep still running, skipping this tick")
      );

      // Unblock first sweep and let it finish
      isBlocked = false;
      jest.advanceTimersByTime(50);
      await Promise.resolve();

      handle.stop();
      warnSpy.mockRestore();
    });
  });

  describe("Operational metrics telemetry (#373)", () => {
    it("updates retention_pruned_rows_total and retention_last_success_seconds", async () => {
      recordRetentionPruned("testnet", "transfers", 1234);
      recordRetentionSuccess("testnet", 1700000000);

      const rendered = await renderMetrics();

      expect(rendered).toContain("retention_pruned_rows_total");
      expect(rendered).toMatch(/retention_pruned_rows_total\{network="testnet",table="transfers"\} \d+/);
      expect(rendered).toContain('retention_last_success_seconds{network="testnet"} 1700000000');
    });
  });
});
