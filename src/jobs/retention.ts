import { prisma } from "../db";

export type PartitionMetadata = {
  name: string;
  schema: string;
  parentTable: string;
  rangeEnd: Date | null;
  sizeBytes: number;
};

export type PartitionQueryRow = {
  name: string;
  schema: string;
  parentTable?: string;
  parent_table?: string;
  sizeBytes?: number | bigint | string;
  size_bytes?: number | bigint | string;
};

export type RetentionPlan = {
  compress: PartitionMetadata[];
  archive: PartitionMetadata[];
  skipped: PartitionMetadata[];
};

function monthsBetween(start: Date, end: Date): number {
  return (end.getFullYear() - start.getFullYear()) * 12 + (end.getMonth() - start.getMonth());
}

export function inferPartitionRangeEnd(name: string): Date | null {
  const match = name.match(/_(\d{4})(\d{2})(\d{2})?$/);
  if (!match) return null;

  const [, yearStr, monthStr, dayStr] = match;
  const year = parseInt(yearStr, 10);
  const month = parseInt(monthStr, 10);
  const day = dayStr ? parseInt(dayStr, 10) : 1;

  if (month < 1 || month > 12) return null;
  if (day < 1 || day > 31) return null;

  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }

  return date;
}

export function formatQualifiedIdentifier(identifier: string): string {
  return identifier
    .split(".")
    .filter(Boolean)
    .map((part) => `"${part.replace(/"/g, '""')}"`)
    .join(".");
}

export function planPartitionRetention(
  partitions: PartitionMetadata[],
  now: Date,
  compressionWindowMonths = 3,
  retentionWindowMonths = 6
): RetentionPlan {
  const compress: PartitionMetadata[] = [];
  const archive: PartitionMetadata[] = [];
  const skipped: PartitionMetadata[] = [];

  for (const partition of partitions) {
    if (!partition.rangeEnd) {
      console.warn(`[retention] Skipping partition with unparseable date: ${partition.name}`);
      skipped.push(partition);
      continue;
    }

    const ageMonths = monthsBetween(partition.rangeEnd, now);

    if (ageMonths >= retentionWindowMonths) {
      archive.push(partition);
    } else if (ageMonths >= compressionWindowMonths) {
      compress.push(partition);
    } else {
      skipped.push(partition);
    }
  }

  return { compress, archive, skipped };
}

export function mapPartitionRowsToPlan(
  rows: PartitionQueryRow[],
  now: Date,
  compressionWindowMonths = 3,
  retentionWindowMonths = 6
): RetentionPlan {
  const partitions: PartitionMetadata[] = [];

  for (const row of rows) {
    const parentTable = row.parentTable ?? row.parent_table ?? "";
    const rawSize = row.sizeBytes ?? row.size_bytes ?? 0;
    const sizeBytes = Number(rawSize);
    const rangeEnd = inferPartitionRangeEnd(row.name);

    partitions.push({
      name: row.name,
      schema: row.schema,
      parentTable,
      rangeEnd,
      sizeBytes,
    });
  }

  return planPartitionRetention(partitions, now, compressionWindowMonths, retentionWindowMonths);
}

export async function runPartitionRetentionJob(options?: {
  compressionWindowMonths?: number;
  retentionWindowMonths?: number;
  now?: Date;
}): Promise<{ compressed: number; archived: number; reclaimedBytes: number; skipped: number }> {
  const compressionWindowMonths = options?.compressionWindowMonths ?? 3;
  const retentionWindowMonths = options?.retentionWindowMonths ?? 6;
  const now = options?.now ?? new Date();

  const partitions = await prisma.$queryRaw<PartitionQueryRow[]>`
    SELECT
      c.oid::regclass::text AS name,
      n.nspname AS schema,
      p.relname AS "parentTable",
      pg_total_relation_size(c.oid) AS "sizeBytes"
    FROM pg_inherits i
    JOIN pg_class c ON c.oid = i.inhrelid
    JOIN pg_class p ON p.oid = i.inhparent
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'wraith'
      AND p.relnamespace = n.oid
      AND c.relkind = 'r'
  `;

  if (partitions.length === 0) {
    return { compressed: 0, archived: 0, reclaimedBytes: 0, skipped: 0 };
  }

  const plan = mapPartitionRowsToPlan(
    partitions,
    now,
    compressionWindowMonths,
    retentionWindowMonths
  );

  let reclaimedBytes = 0;
  let compressed = 0;
  let archived = 0;
  let failed = 0;

  await prisma.$executeRawUnsafe('CREATE SCHEMA IF NOT EXISTS "wraith_archive"');

  for (const partition of plan.compress) {
    try {
      // Adjusts TOAST tuple threshold for future writes without recompressing existing rows,
      // so neither `compressed` nor `reclaimedBytes` is incremented here.
      await prisma.$executeRawUnsafe(
        `ALTER TABLE ${formatQualifiedIdentifier(partition.name)} SET (toast_tuple_target = 128)`
      );
    } catch (err) {
      failed += 1;
      console.warn(`[retention] Failed to update TOAST target for partition ${partition.name}:`, err);
    }
  }

  for (const partition of plan.archive) {
    try {
      await prisma.$executeRawUnsafe(
        `ALTER TABLE ${formatQualifiedIdentifier(partition.name)} SET SCHEMA "wraith_archive"`
      );
      archived += 1;
      reclaimedBytes += partition.sizeBytes;
    } catch (err) {
      failed += 1;
      console.warn(`[retention] Failed to archive partition ${partition.name}:`, err);
    }
  }

  const status = failed > 0 ? "partial_failure" : "completed";

  await prisma.$executeRawUnsafe(`
    INSERT INTO "wraith"."RetentionJobRun" ("compressed", "archived", "reclaimedBytes", "skipped", "status", "finishedAt")
    VALUES (${compressed}, ${archived}, ${reclaimedBytes}, ${plan.skipped.length}, '${status}', NOW())
  `);

  console.log(
    `[retention] compressed=${compressed} archived=${archived} reclaimedBytes=${reclaimedBytes} skipped=${plan.skipped.length}`
  );

  return { compressed, archived, reclaimedBytes, skipped: plan.skipped.length };
}

export function startPartitionRetentionJob(): NodeJS.Timeout | null {
  const intervalMs = parseInt(process.env.PARTITION_RETENTION_INTERVAL_MS ?? `${6 * 60 * 60 * 1000}`, 10);
  if (Number.isNaN(intervalMs) || intervalMs <= 0) {
    return null;
  }

  void runPartitionRetentionJob().catch((error) => {
    console.error("[retention] Job failed:", error);
  });

  return setInterval(() => {
    void runPartitionRetentionJob().catch((error) => {
      console.error("[retention] Job failed:", error);
    });
  }, intervalMs);
}
