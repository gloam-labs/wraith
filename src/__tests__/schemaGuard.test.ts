/**
 * The boot-time schema guard.
 *
 * It decides whether a refused `prisma db push` is safe to consent to. Getting
 * that wrong in either direction is expensive: too strict and the service sits
 * in a crash loop over a harmless index (which happened); too loose and a
 * column of offramp orders — records of real naira paid to real bank accounts —
 * disappears during a routine deploy.
 */
import { execSync } from "child_process";
import {
  isDatabaseUnreachable,
  onlyAddsUniqueConstraints,
  pushSchema,
  redactDatabaseUrl,
  PRISMA_BIN,
  SCHEMA_PUSH_TIMEOUT_MS,
} from "../schemaGuard";

jest.mock("child_process", () => ({
  execSync: jest.fn(),
}));

/** Verbatim from the Render deploy that put wraith in a crash loop. */
const ADDED_UNIQUE_CONSTRAINT = `
⚠️  There might be data loss when applying the changes:

  • A unique constraint covering the columns \`[network,publicId]\` on the table \`OfframpOrder\` will be added. If there are existing duplicate values, this will fail.


Error: Use the --accept-data-loss flag to ignore the data loss warnings like prisma db push --accept-data-loss
`;

describe("onlyAddsUniqueConstraints", () => {
  it("consents to an added unique constraint", () => {
    // Nothing is dropped: the index either builds or fails on a duplicate.
    expect(onlyAddsUniqueConstraints(ADDED_UNIQUE_CONSTRAINT)).toBe(true);
  });

  it("consents when every warning is an added constraint", () => {
    const output = `
⚠️  There might be data loss when applying the changes:

  • A unique constraint covering the columns \`[network,publicId]\` on the table \`OfframpOrder\` will be added. If there are existing duplicate values, this will fail.
  • A unique constraint covering the columns \`[network,orderId]\` on the table \`NgnOrder\` will be added. If there are existing duplicate values, this will fail.
`;
    expect(onlyAddsUniqueConstraints(output)).toBe(true);
  });

  // The reason the guard exists.
  it("refuses a dropped column", () => {
    const output = `
⚠️  There might be data loss when applying the changes:

  • You are about to drop the column \`settledNGN\` on the \`OfframpOrder\` table, which still contains 412 non-null values.
`;
    expect(onlyAddsUniqueConstraints(output)).toBe(false);
  });

  // The dangerous case: one real drop hiding behind something harmless. All or
  // nothing is what makes this safe.
  it("refuses a drop even when an added constraint is alongside it", () => {
    const output = `
⚠️  There might be data loss when applying the changes:

  • A unique constraint covering the columns \`[network,publicId]\` on the table \`OfframpOrder\` will be added. If there are existing duplicate values, this will fail.
  • You are about to drop the column \`depositTxHash\` on the \`OfframpOrder\` table, which still contains 97 non-null values.
`;
    expect(onlyAddsUniqueConstraints(output)).toBe(false);
  });

  it("refuses a narrowed column type", () => {
    const output = `
⚠️  There might be data loss when applying the changes:

  • You are about to alter the column \`amountNGN\` on the \`OfframpOrder\` table, which contains 412 non-null values. The data in that column will be cast from \`Text\` to \`Decimal(10,2)\`.
`;
    expect(onlyAddsUniqueConstraints(output)).toBe(false);
  });

  // A failure with no warnings is not a data-loss refusal at all — it is a
  // connection error, a bad DATABASE_URL, a syntax error. Consenting to those
  // would retry with --accept-data-loss for no reason.
  it("refuses when there are no warnings to read", () => {
    expect(onlyAddsUniqueConstraints("")).toBe(false);
    expect(
      onlyAddsUniqueConstraints("Error: P1001: Can't reach database server at `db:5432`"),
    ).toBe(false);
  });
});

describe("isDatabaseUnreachable", () => {
  /** Verbatim from the Render deploy of 2026-11-10, host elided. */
  const UNREACHABLE = `
Prisma schema loaded from prisma/schema.prisma
Datasource "db": PostgreSQL database "postgres", schema "wraith" at "db.example.invalid:5432"

Error: P1001: Can't reach database server at \`db.example.invalid:5432\`

Please make sure your database server is running at \`db.example.invalid:5432\`.
`;

  it("recognises a database that could not be reached", () => {
    expect(isDatabaseUnreachable(UNREACHABLE)).toBe(true);
  });

  it("recognises the timeout and closed-connection codes", () => {
    expect(isDatabaseUnreachable("Error: P1002: The database server was reached but timed out")).toBe(true);
    expect(isDatabaseUnreachable("Error: P1008: Operations timed out")).toBe(true);
    expect(isDatabaseUnreachable("Error: P1017: Server has closed the connection")).toBe(true);
  });

  it("does not mistake a refused schema change for an unreachable database", () => {
    // Retrying this would loop on a change that will never apply by itself.
    expect(isDatabaseUnreachable(ADDED_UNIQUE_CONSTRAINT)).toBe(false);
    expect(isDatabaseUnreachable("")).toBe(false);
  });

  it("is never something onlyAddsUniqueConstraints consents to", () => {
    expect(onlyAddsUniqueConstraints(UNREACHABLE)).toBe(false);
  });
});

describe("redactDatabaseUrl", () => {
  it("redacts postgres and postgresql connection strings", () => {
    const raw = "Connection error to postgres://user:super_secret_pw@db.internal.example:5432/wraith_db";
    const redacted = redactDatabaseUrl(raw);
    expect(redacted).not.toContain("super_secret_pw");
    expect(redacted).not.toContain("user:super_secret_pw");
    expect(redacted).toContain("[REDACTED]");
  });

  it("redacts credentials in postgresql URLs", () => {
    const raw = "Error: P1001 at postgresql://wraith_admin:p%40ssw0rd!@db.internal:5432/prod?schema=wraith";
    const redacted = redactDatabaseUrl(raw);
    expect(redacted).not.toContain("wraith_admin");
    expect(redacted).not.toContain("p%40ssw0rd!");
    expect(redacted).toContain("[REDACTED]");
  });

  it("redacts process.env.DATABASE_URL if present in output", () => {
    const originalEnv = process.env.DATABASE_URL;
    try {
      process.env.DATABASE_URL = "postgres://env_user:env_pass@host:5432/db";
      const raw = "Failed to connect to postgres://env_user:env_pass@host:5432/db server";
      const redacted = redactDatabaseUrl(raw);
      expect(redacted).not.toContain("env_pass");
      expect(redacted).toContain("[REDACTED]");
    } finally {
      process.env.DATABASE_URL = originalEnv;
    }
  });

  it("leaves outputs without database URLs untouched", () => {
    const raw = "The database is already in sync with the Prisma schema.";
    expect(redactDatabaseUrl(raw)).toBe(raw);
  });
});

describe("pushSchema", () => {
  const mockExecSync = execSync as unknown as jest.Mock;
  let stdoutSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    stdoutSpy = jest.spyOn(process.stdout, "write").mockImplementation(() => true);
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
  });

  it("calls the local Prisma binary and never npx", () => {
    mockExecSync.mockReturnValue("The database is in sync.");
    const res = pushSchema();

    expect(res).toEqual({ ok: true });
    expect(mockExecSync).toHaveBeenCalledTimes(1);
    const [command, options] = mockExecSync.mock.calls[0];
    expect(command).toContain(PRISMA_BIN);
    expect(command).not.toContain("npx");
    expect(options).toMatchObject({
      timeout: SCHEMA_PUSH_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
  });

  it("passes extraArgs to command when supplied", () => {
    mockExecSync.mockReturnValue("Changes applied.");
    const res = pushSchema("--accept-data-loss");

    expect(res).toEqual({ ok: true });
    const [command] = mockExecSync.mock.calls[0];
    expect(command).toBe(`${PRISMA_BIN} db push --accept-data-loss`);
  });

  it("returns timedOut: true and kills child when command times out", () => {
    const timeoutError = Object.assign(new Error("Command timed out after 120000ms"), {
      code: "ETIMEDOUT",
      signal: "SIGKILL",
      killed: true,
      stdout: "",
      stderr: "Command execution timed out",
    });
    mockExecSync.mockImplementation(() => {
      throw timeoutError;
    });

    const res = pushSchema();
    expect(res).toEqual({
      ok: false,
      output: "Command execution timed out",
      timedOut: true,
    });
  });

  it("recognises SIGTERM or message timeout as timedOut: true", () => {
    const sigtermError = Object.assign(new Error("timed out"), {
      signal: "SIGTERM",
      stdout: "",
      stderr: "Process terminated",
    });
    mockExecSync.mockImplementation(() => {
      throw sigtermError;
    });

    const res = pushSchema();
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.timedOut).toBe(true);
    }
  });

  it("returns timedOut: false when command fails for non-timeout reasons", () => {
    const refusalError = Object.assign(new Error("Command failed"), {
      code: "1",
      stdout: ADDED_UNIQUE_CONSTRAINT,
      stderr: "",
    });
    mockExecSync.mockImplementation(() => {
      throw refusalError;
    });

    const res = pushSchema();
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.timedOut).toBe(false);
      expect(res.output).toContain("There might be data loss");
    }
  });

  it("never prints database URL or credentials to stdout", () => {
    const secretUrl = "postgres://superadmin:ultra_secret_pw123@db.prod.example.com:5432/veil";
    const errorWithUrl = Object.assign(new Error("Connection error"), {
      code: "P1001",
      stdout: `Connecting to ${secretUrl}...`,
      stderr: `Fatal: could not reach ${secretUrl}`,
    });
    mockExecSync.mockImplementation(() => {
      throw errorWithUrl;
    });

    pushSchema();

    expect(stdoutSpy).toHaveBeenCalled();
    for (const [printed] of stdoutSpy.mock.calls) {
      expect(printed).not.toContain(secretUrl);
      expect(printed).not.toContain("ultra_secret_pw123");
      expect(printed).toContain("[REDACTED]");
    }
  });
});
