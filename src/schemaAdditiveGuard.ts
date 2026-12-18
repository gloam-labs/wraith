/**
 * Schema Additive Guard — Verification Logic
 *
 * Verifies that changes to prisma/schema.prisma are 100% additive and safe for
 * zero-downtime production deployment.
 *
 * Calls `pushSchema` and `onlyAddsUniqueConstraints` from `src/schemaGuard.ts`
 * to replicate the exact startup convergence contract of the production service.
 *
 * When non-additive changes (dropped columns, renamed columns, narrowed types,
 * or new required columns without defaults on populated tables) are detected:
 * - Emits clear warnings to stderr
 * - Formats and appends a detailed Markdown report to $GITHUB_STEP_SUMMARY
 * - Exits with status code 1
 */

import "dotenv/config";
import * as fs from "fs";
import { pushSchema, onlyAddsUniqueConstraints } from "./schemaGuard";

export interface SchemaCheckReport {
  ok: boolean;
  warnings: string[];
  output: string;
  consentedUniqueConstraints: boolean;
}

export function extractPrismaWarnings(output: string): string[] {
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("•") || line.startsWith("Error:") || line.includes("data loss"));
}

export function runAdditiveSchemaCheck(): SchemaCheckReport {
  console.log("[schema-guard] Attempting schema convergence via prisma db push (strict mode)...");
  const first = pushSchema();

  if (first.ok) {
    console.log("[schema-guard] OK: Schema push succeeded cleanly with zero data-loss warnings.");
    return {
      ok: true,
      warnings: [],
      output: "",
      consentedUniqueConstraints: false,
    };
  }

  // Check if every warning is an added unique constraint
  if (onlyAddsUniqueConstraints(first.output)) {
    console.warn(
      "[schema-guard] Schema push raised warnings, but all warnings are added unique constraints. Retrying with consent (--accept-data-loss)...",
    );
    const retry = pushSchema("--accept-data-loss");
    if (retry.ok) {
      console.log("[schema-guard] OK: Unique constraints converged successfully.");
      return {
        ok: true,
        warnings: extractPrismaWarnings(first.output),
        output: first.output,
        consentedUniqueConstraints: true,
      };
    }

    console.error("[schema-guard] ERROR: Retried schema push with consent failed.");
    return {
      ok: false,
      warnings: extractPrismaWarnings(retry.output),
      output: retry.output,
      consentedUniqueConstraints: false,
    };
  }

  // Refused destructive change
  const warnings = extractPrismaWarnings(first.output);
  console.error("[schema-guard] REFUSED: Prisma reported destructive data-loss warnings:");
  for (const w of warnings) {
    console.error(`  ${w}`);
  }

  return {
    ok: false,
    warnings,
    output: first.output,
    consentedUniqueConstraints: false,
  };
}

export function writeGithubStepSummary(report: SchemaCheckReport): void {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;

  try {
    if (report.ok) {
      const markdown = [
        "## ✅ Schema Change Verified (Additive)",
        "",
        report.consentedUniqueConstraints
          ? "Prisma applied schema changes containing added unique constraints safely."
          : "Prisma converged the database schema cleanly with zero data-loss warnings.",
        "",
        "> **Zero-Downtime Guarantee:** This change is additive and safe to deploy alongside existing production tables.",
      ].join("\n");
      fs.appendFileSync(summaryPath, markdown + "\n\n", "utf8");
    } else {
      const warningLines =
        report.warnings.length > 0
          ? report.warnings.map((w) => `- \`${w}\``).join("\n")
          : "- _No explicit bulleted warnings captured (see log for full Prisma output)._";

      const markdown = [
        "## ❌ Non-Additive Schema Change Refused",
        "",
        "Prisma refused to apply `prisma db push` because the changes would cause data loss on populated tables.",
        "",
        "Wraith converges its database schema on startup without `--accept-data-loss`. If this pull request merges, the production service will fail to start on the next deploy.",
        "",
        "### Prisma Data-Loss Warnings:",
        warningLines,
        "",
        "### Prohibited Non-Additive Changes:",
        "- Dropping or renaming an existing column or table",
        "- Narrowing a column type (e.g. `String` to `Int`)",
        "- Adding a required column (`NOT NULL`) without a `@default(...)` value when the table already has rows",
        "",
        "### How to fix:",
        "Follow the **Expand-Contract** pattern documented in [CONTRIBUTING.md](CONTRIBUTING.md#additive-database-schema-changes):",
        "1. Make new columns nullable or provide a safe `@default(...)`.",
        "2. Ship code that writes to both columns if migrating data.",
        "3. Only drop or rename columns in a subsequent coordinated migration after all rows are migrated.",
      ].join("\n");
      fs.appendFileSync(summaryPath, markdown + "\n\n", "utf8");
    }
  } catch (err) {
    console.warn("[schema-guard] Failed writing to GITHUB_STEP_SUMMARY:", err);
  }
}

export function main(): void {
  const report = runAdditiveSchemaCheck();
  writeGithubStepSummary(report);

  if (!report.ok) {
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}
