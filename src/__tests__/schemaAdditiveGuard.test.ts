/**
 * Unit tests for schema additive check logic and GitHub Step Summary formatting.
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as schemaGuard from "../schemaGuard";
import {
  extractPrismaWarnings,
  runAdditiveSchemaCheck,
  writeGithubStepSummary,
  type SchemaCheckReport,
} from "../schemaAdditiveGuard";

jest.mock("../schemaGuard", () => ({
  pushSchema: jest.fn(),
  onlyAddsUniqueConstraints: jest.requireActual("../schemaGuard").onlyAddsUniqueConstraints,
  isDatabaseUnreachable: jest.requireActual("../schemaGuard").isDatabaseUnreachable,
}));

describe("check-schema-additive", () => {
  const mockedPushSchema = schemaGuard.pushSchema as jest.MockedFunction<typeof schemaGuard.pushSchema>;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe("extractPrismaWarnings", () => {
    it("extracts bullets and data-loss warning lines", () => {
      const output = `
Prisma schema loaded from prisma/schema.prisma
Datasource "db": PostgreSQL database

⚠️  There might be data loss when applying the changes:

  • You are about to drop the column \`amountNGN\` on the \`OfframpOrder\` table, which still contains 100 non-null values.
  • A unique constraint covering the columns \`[network,idempotencyKey]\` on the table \`OfframpOrder\` will be added.

Error: Use the --accept-data-loss flag to ignore the data loss warnings
`;
      const warnings = extractPrismaWarnings(output);
      expect(warnings).toEqual([
        "⚠️  There might be data loss when applying the changes:",
        "• You are about to drop the column `amountNGN` on the `OfframpOrder` table, which still contains 100 non-null values.",
        "• A unique constraint covering the columns `[network,idempotencyKey]` on the table `OfframpOrder` will be added.",
        "Error: Use the --accept-data-loss flag to ignore the data loss warnings",
      ]);
    });

    it("returns empty array for clean output", () => {
      expect(extractPrismaWarnings("Everything is in sync.")).toEqual([]);
    });
  });

  describe("runAdditiveSchemaCheck", () => {
    it("returns ok: true when first pushSchema succeeds cleanly", () => {
      mockedPushSchema.mockReturnValueOnce({ ok: true });

      const report = runAdditiveSchemaCheck();
      expect(report.ok).toBe(true);
      expect(report.warnings).toEqual([]);
      expect(report.consentedUniqueConstraints).toBe(false);
      expect(mockedPushSchema).toHaveBeenCalledTimes(1);
      expect(mockedPushSchema).toHaveBeenCalledWith();
    });

    it("retries and succeeds when warnings are only added unique constraints", () => {
      const uniqueOutput = `
⚠️  There might be data loss when applying the changes:

  • A unique constraint covering the columns \`[network,publicId]\` on the table \`OfframpOrder\` will be added. If there are existing duplicate values, this will fail.
`;
      // First attempt fails with unique constraint warning
      mockedPushSchema.mockReturnValueOnce({ ok: false, output: uniqueOutput });
      // Retry with consent succeeds
      mockedPushSchema.mockReturnValueOnce({ ok: true });

      const report = runAdditiveSchemaCheck();
      expect(report.ok).toBe(true);
      expect(report.consentedUniqueConstraints).toBe(true);
      expect(mockedPushSchema).toHaveBeenCalledTimes(2);
      expect(mockedPushSchema).toHaveBeenNthCalledWith(1);
      expect(mockedPushSchema).toHaveBeenNthCalledWith(2, "--accept-data-loss");
    });

    it("fails and does not retry when output contains a dropped column", () => {
      const dropOutput = `
⚠️  There might be data loss when applying the changes:

  • You are about to drop the column \`rate\` on the \`OfframpOrder\` table, which still contains 50 non-null values.
`;
      mockedPushSchema.mockReturnValueOnce({ ok: false, output: dropOutput });

      const report = runAdditiveSchemaCheck();
      expect(report.ok).toBe(false);
      expect(report.consentedUniqueConstraints).toBe(false);
      expect(report.warnings.some((w) => w.includes("You are about to drop the column `rate`"))).toBe(true);
      expect(mockedPushSchema).toHaveBeenCalledTimes(1);
    });

    it("fails and does not retry when output contains a renamed or altered column", () => {
      const alterOutput = `
⚠️  There might be data loss when applying the changes:

  • You are about to alter the column \`amountNGN\` on the \`OfframpOrder\` table, which contains 412 non-null values. The data in that column will be cast from \`Text\` to \`Decimal(10,2)\`.
`;
      mockedPushSchema.mockReturnValueOnce({ ok: false, output: alterOutput });

      const report = runAdditiveSchemaCheck();
      expect(report.ok).toBe(false);
      expect(report.warnings.some((w) => w.includes("You are about to alter the column `amountNGN`"))).toBe(true);
      expect(mockedPushSchema).toHaveBeenCalledTimes(1);
    });

    it("fails when a new required column without default cannot be added to populated table", () => {
      const requiredOutput = `
Error: An error occurred while running the push query:
  • Added the required column \`newRequiredField\` to the \`TokenTransfer\` table without a default value. There are 10 rows in this table, it is not possible to execute this step.
`;
      mockedPushSchema.mockReturnValueOnce({ ok: false, output: requiredOutput });

      const report = runAdditiveSchemaCheck();
      expect(report.ok).toBe(false);
      expect(report.warnings.some((w) => w.includes("Added the required column `newRequiredField`"))).toBe(true);
      expect(mockedPushSchema).toHaveBeenCalledTimes(1);
    });

    it("fails when retrying unique constraints fails", () => {
      const uniqueOutput = `
⚠️  There might be data loss when applying the changes:

  • A unique constraint covering the columns \`[network,publicId]\` on the table \`OfframpOrder\` will be added.
`;
      mockedPushSchema.mockReturnValueOnce({ ok: false, output: uniqueOutput });
      mockedPushSchema.mockReturnValueOnce({
        ok: false,
        output: "Error: Unique constraint failed on the fields: (`network`,`publicId`)",
      });

      const report = runAdditiveSchemaCheck();
      expect(report.ok).toBe(false);
      expect(mockedPushSchema).toHaveBeenCalledTimes(2);
    });
  });

  describe("writeGithubStepSummary", () => {
    let tmpSummaryFile: string;

    beforeEach(() => {
      tmpSummaryFile = path.join(os.tmpdir(), `test_step_summary_${Date.now()}_${Math.random()}.md`);
      process.env.GITHUB_STEP_SUMMARY = tmpSummaryFile;
    });

    afterEach(() => {
      delete process.env.GITHUB_STEP_SUMMARY;
      try {
        if (fs.existsSync(tmpSummaryFile)) {
          fs.unlinkSync(tmpSummaryFile);
        }
      } catch {}
    });

    it("writes success markdown when report is ok", () => {
      const report: SchemaCheckReport = {
        ok: true,
        warnings: [],
        output: "",
        consentedUniqueConstraints: false,
      };

      writeGithubStepSummary(report, tmpSummaryFile);
      const content = fs.readFileSync(tmpSummaryFile, "utf8");
      expect(content).toContain("## ✅ Schema Change Verified (Additive)");
      expect(content).toContain("Zero-Downtime Guarantee");
    });

    it("writes refusal markdown with warnings and instructions when report is failed", () => {
      const report: SchemaCheckReport = {
        ok: false,
        warnings: [
          "• You are about to drop the column `amountNGN` on the `OfframpOrder` table.",
        ],
        output: "mock output",
        consentedUniqueConstraints: false,
      };

      writeGithubStepSummary(report, tmpSummaryFile);
      const content = fs.readFileSync(tmpSummaryFile, "utf8");
      expect(content).toContain("## ❌ Non-Additive Schema Change Refused");
      expect(content).toContain("You are about to drop the column `amountNGN`");
      expect(content).toContain("Expand-Contract");
    });
  });
});
