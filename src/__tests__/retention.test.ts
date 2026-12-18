import {
  planPartitionRetention,
  mapPartitionRowsToPlan,
  inferPartitionRangeEnd,
  formatQualifiedIdentifier,
  runPartitionRetentionJob,
  startPartitionRetentionJob,
  type PartitionMetadata,
  type PartitionQueryRow,
} from "../jobs/retention";
import { prisma } from "../db";

jest.mock("../db", () => ({
  prisma: {
    $queryRaw: jest.fn(),
    $executeRawUnsafe: jest.fn(),
  },
}));

describe("Partition retention unit tests (#294)", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...originalEnv };
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  describe("formatQualifiedIdentifier", () => {
    it("wraps single identifier in double quotes", () => {
      expect(formatQualifiedIdentifier("token_transfers")).toBe('"token_transfers"');
    });

    it("formats schema-qualified identifier", () => {
      expect(formatQualifiedIdentifier("wraith.token_transfers")).toBe('"wraith"."token_transfers"');
    });

    it("doubles embedded double quotes to safely quote identifiers", () => {
      expect(formatQualifiedIdentifier('table"with"quotes')).toBe('"table""with""quotes"');
      expect(formatQualifiedIdentifier('wraith."weird".table')).toBe('"wraith"."""weird"""."table"');
    });

    it("filters empty segments", () => {
      expect(formatQualifiedIdentifier(".wraith..table.")).toBe('"wraith"."table"');
    });
  });

  describe("inferPartitionRangeEnd", () => {
    it("parses year and month from _YYYYMM suffix", () => {
      const date = inferPartitionRangeEnd("token_transfers_202406");
      expect(date).toEqual(new Date(Date.UTC(2024, 5, 1)));
    });

    it("parses year, month, and day from _YYYYMMDD suffix", () => {
      const date = inferPartitionRangeEnd("token_transfers_20240615");
      expect(date).toEqual(new Date(Date.UTC(2024, 5, 15)));
    });

    it("returns null when no valid date suffix is present", () => {
      expect(inferPartitionRangeEnd("token_transfers")).toBeNull();
      expect(inferPartitionRangeEnd("token_transfers_latest")).toBeNull();
      expect(inferPartitionRangeEnd("token_transfers_123")).toBeNull();
    });

    it("returns null for unreal calendar dates such as month 13 or invalid day", () => {
      expect(inferPartitionRangeEnd("token_transfers_202413")).toBeNull();
      expect(inferPartitionRangeEnd("token_transfers_20241301")).toBeNull();
      expect(inferPartitionRangeEnd("token_transfers_20240001")).toBeNull();
      expect(inferPartitionRangeEnd("token_transfers_20240231")).toBeNull();
      expect(inferPartitionRangeEnd("token_transfers_20240431")).toBeNull();
    });
  });

  describe("planPartitionRetention", () => {
    it("compresses older partitions and archives partitions beyond the retention window", () => {
      const now = new Date("2024-12-15T00:00:00.000Z");
      const partitions: PartitionMetadata[] = [
        {
          name: "token_transfers_202406",
          schema: "wraith",
          parentTable: "token_transfers",
          rangeEnd: new Date("2024-06-01T00:00:00.000Z"),
          sizeBytes: 1_024,
        },
        {
          name: "token_transfers_202409",
          schema: "wraith",
          parentTable: "token_transfers",
          rangeEnd: new Date("2024-09-01T00:00:00.000Z"),
          sizeBytes: 2_048,
        },
        {
          name: "token_transfers_202411",
          schema: "wraith",
          parentTable: "token_transfers",
          rangeEnd: new Date("2024-11-01T00:00:00.000Z"),
          sizeBytes: 4_096,
        },
      ];

      const plan = planPartitionRetention(partitions, now, 3, 6);

      expect(plan.compress.map((partition) => partition.name)).toEqual(["token_transfers_202409"]);
      expect(plan.archive.map((partition) => partition.name)).toEqual(["token_transfers_202406"]);
      expect(plan.skipped.map((partition) => partition.name)).toEqual(["token_transfers_202411"]);
    });

    it("skips partitions with null rangeEnd and logs a warning", () => {
      const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
      const now = new Date("2024-12-15T00:00:00.000Z");
      const partitions: PartitionMetadata[] = [
        {
          name: "token_transfers_default",
          schema: "wraith",
          parentTable: "token_transfers",
          rangeEnd: null,
          sizeBytes: 10_000,
        },
      ];

      const plan = planPartitionRetention(partitions, now, 3, 6);

      expect(plan.skipped.map((p) => p.name)).toEqual(["token_transfers_default"]);
      expect(plan.archive).toEqual([]);
      expect(plan.compress).toEqual([]);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("Skipping partition with unparseable date: token_transfers_default")
      );

      warnSpy.mockRestore();
    });
  });

  describe("mapPartitionRowsToPlan pure mapping", () => {
    it("routes unparseable and undated partitions to skipped without archiving", () => {
      const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
      const now = new Date("2024-12-15T00:00:00.000Z");
      const rows: PartitionQueryRow[] = [
        {
          name: "token_transfers_default",
          schema: "wraith",
          parentTable: "token_transfers",
          sizeBytes: 5000,
        },
        {
          name: "token_transfers_custom_partition",
          schema: "wraith",
          parentTable: "token_transfers",
          sizeBytes: 7000,
        },
        {
          name: "token_transfers_202401",
          schema: "wraith",
          parentTable: "token_transfers",
          sizeBytes: 9000,
        },
      ];

      const plan = mapPartitionRowsToPlan(rows, now, 3, 6);

      expect(plan.skipped.map((p) => p.name)).toContain("token_transfers_default");
      expect(plan.skipped.map((p) => p.name)).toContain("token_transfers_custom_partition");
      expect(plan.archive.map((p) => p.name)).toEqual(["token_transfers_202401"]);
      expect(plan.compress).toEqual([]);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("Skipping partition with unparseable date: token_transfers_default")
      );
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("Skipping partition with unparseable date: token_transfers_custom_partition")
      );

      warnSpy.mockRestore();
    });

    it("carries real sizeBytes from query result whether snake_case or camelCase", () => {
      const now = new Date("2024-12-15T00:00:00.000Z");
      const rows: PartitionQueryRow[] = [
        {
          name: "token_transfers_202401",
          schema: "wraith",
          parent_table: "token_transfers",
          size_bytes: 12345,
        } as unknown as PartitionQueryRow,
        {
          name: "token_transfers_202402",
          schema: "wraith",
          parentTable: "token_transfers",
          sizeBytes: 67890,
        },
      ];

      const plan = mapPartitionRowsToPlan(rows, now, 3, 6);

      expect(plan.archive).toHaveLength(2);
      expect(plan.archive[0].sizeBytes).toBe(12345);
      expect(plan.archive[0].parentTable).toBe("token_transfers");
      expect(plan.archive[1].sizeBytes).toBe(67890);
      expect(plan.archive[1].parentTable).toBe("token_transfers");
    });
  });

  describe("runPartitionRetentionJob unit flow", () => {
    it("executes compression, archive DDL and logs run to database", async () => {
      const mockPartitions = [
        { name: "token_transfers_202401", schema: "wraith", parentTable: "token_transfers", sizeBytes: 5000 },
        { name: "token_transfers_202407", schema: "wraith", parentTable: "token_transfers", sizeBytes: 3000 },
        { name: "token_transfers_202411", schema: "wraith", parentTable: "token_transfers", sizeBytes: 1000 },
      ];

      (prisma.$queryRaw as jest.Mock).mockResolvedValue(mockPartitions);
      (prisma.$executeRawUnsafe as jest.Mock).mockResolvedValue(1);

      const result = await runPartitionRetentionJob({
        compressionWindowMonths: 3,
        retentionWindowMonths: 6,
        now: new Date("2024-12-01T00:00:00.000Z"),
      });

      expect(result).toEqual({
        compressed: 0,
        archived: 1,
        reclaimedBytes: 5000,
        skipped: 1,
      });

      expect(prisma.$executeRawUnsafe).toHaveBeenCalledWith('CREATE SCHEMA IF NOT EXISTS "wraith_archive"');
      expect(prisma.$executeRawUnsafe).toHaveBeenCalledWith(
        expect.stringContaining('ALTER TABLE "token_transfers_202407" SET (toast_tuple_target = 128)')
      );
      expect(prisma.$executeRawUnsafe).toHaveBeenCalledWith(
        expect.stringContaining('ALTER TABLE "token_transfers_202401" SET SCHEMA "wraith_archive"')
      );
      expect(prisma.$executeRawUnsafe).toHaveBeenCalledWith(
        expect.stringContaining("'completed'")
      );
    });

    it("continues, logs warning, and records partial_failure if an individual partition DDL throws", async () => {
      const mockPartitions = [
        { name: "token_transfers_202401", schema: "wraith", parentTable: "token_transfers", sizeBytes: 5000 },
        { name: "token_transfers_202402", schema: "wraith", parentTable: "token_transfers", sizeBytes: 4000 },
      ];

      (prisma.$queryRaw as jest.Mock).mockResolvedValue(mockPartitions);
      (prisma.$executeRawUnsafe as jest.Mock)
        .mockResolvedValueOnce(1) // CREATE SCHEMA
        .mockRejectedValueOnce(new Error("relation does not exist")) // first archive fails
        .mockResolvedValueOnce(1) // second archive succeeds
        .mockResolvedValueOnce(1); // INSERT log

      const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});

      const result = await runPartitionRetentionJob({
        compressionWindowMonths: 3,
        retentionWindowMonths: 6,
        now: new Date("2024-12-01T00:00:00.000Z"),
      });

      expect(result.archived).toBe(1);
      expect(result.reclaimedBytes).toBe(4000);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("Failed to archive partition token_transfers_202401:"),
        expect.any(Error)
      );
      expect(prisma.$executeRawUnsafe).toHaveBeenCalledWith(
        expect.stringContaining("'partial_failure'")
      );

      warnSpy.mockRestore();
    });

    it("writes no RetentionJobRun row and runs no DDL when no partitions exist", async () => {
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);

      const result = await runPartitionRetentionJob();

      expect(result).toEqual({
        compressed: 0,
        archived: 0,
        reclaimedBytes: 0,
        skipped: 0,
      });

      expect(prisma.$executeRawUnsafe).not.toHaveBeenCalled();
    });

    it("does not archive partitions whose date cannot be read during job execution", async () => {
      const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
      const mockPartitions = [
        { name: "token_transfers_default", schema: "wraith", parentTable: "token_transfers", sizeBytes: 15000 },
        { name: "token_transfers_202401", schema: "wraith", parentTable: "token_transfers", sizeBytes: 5000 },
      ];

      (prisma.$queryRaw as jest.Mock).mockResolvedValue(mockPartitions);
      (prisma.$executeRawUnsafe as jest.Mock).mockResolvedValue(1);

      const result = await runPartitionRetentionJob({
        compressionWindowMonths: 3,
        retentionWindowMonths: 6,
        now: new Date("2024-12-01T00:00:00.000Z"),
      });

      expect(result.archived).toBe(1);
      expect(result.reclaimedBytes).toBe(5000);
      expect(result.skipped).toBe(1);

      expect(prisma.$executeRawUnsafe).toHaveBeenCalledWith(
        expect.stringContaining('ALTER TABLE "token_transfers_202401" SET SCHEMA "wraith_archive"')
      );
      expect(prisma.$executeRawUnsafe).not.toHaveBeenCalledWith(
        expect.stringContaining('ALTER TABLE "token_transfers_default" SET SCHEMA "wraith_archive"')
      );

      warnSpy.mockRestore();
    });
  });

  describe("startPartitionRetentionJob", () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it("returns null if interval is disabled or invalid", () => {
      process.env.PARTITION_RETENTION_INTERVAL_MS = "0";
      expect(startPartitionRetentionJob()).toBeNull();

      process.env.PARTITION_RETENTION_INTERVAL_MS = "-100";
      expect(startPartitionRetentionJob()).toBeNull();

      process.env.PARTITION_RETENTION_INTERVAL_MS = "invalid";
      expect(startPartitionRetentionJob()).toBeNull();
    });

    it("schedules recurring retention job when interval is positive", () => {
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);
      (prisma.$executeRawUnsafe as jest.Mock).mockResolvedValue(1);

      process.env.PARTITION_RETENTION_INTERVAL_MS = "3600000";
      const timer = startPartitionRetentionJob();

      expect(timer).not.toBeNull();
      if (timer) clearInterval(timer);
    });

    it("handles and logs unhandled errors from runPartitionRetentionJob", async () => {
      (prisma.$queryRaw as jest.Mock).mockRejectedValue(new Error("DB Connection Error"));
      const errSpy = jest.spyOn(console, "error").mockImplementation(() => {});

      process.env.PARTITION_RETENTION_INTERVAL_MS = "5000";
      const timer = startPartitionRetentionJob();

      // Flush microtasks and interval tick
      await jest.advanceTimersByTimeAsync(5000);

      expect(errSpy).toHaveBeenCalledWith("[retention] Job failed:", expect.any(Error));

      if (timer) clearInterval(timer);
      errSpy.mockRestore();
    });
  });
});
