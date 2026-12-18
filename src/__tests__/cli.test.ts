import {
  USAGE,
  parseArgs,
  validateIntegerFlag,
  validateBackfillArgs,
  MAX_CONCURRENCY,
  main,
} from "../cli";
import { runBackfill } from "../ingest/backfill";

jest.mock("../ingest/backfill", () => ({
  runBackfill: jest.fn(async () => undefined),
}));

const mockRunBackfill = runBackfill as jest.MockedFunction<typeof runBackfill>;

describe("CLI argument parsing & validation", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe("parseArgs", () => {
    it("parses numeric and string flags", () => {
      const args = parseArgs(["--from", "10", "--to", "20", "--network", "testnet"]);
      expect(args).toEqual({
        from: 10,
        to: 20,
        network: "testnet",
      });
    });

    it("parses boolean flags when no value follows or next token is a flag", () => {
      const args = parseArgs(["--force", "--from", "--to", "10"]);
      expect(args).toEqual({
        force: true,
        from: true,
        to: 10,
      });
    });

    it("keeps non-numeric string values as strings", () => {
      const args = parseArgs(["--from", "abc", "--to", "xyz"]);
      expect(args).toEqual({
        from: "abc",
        to: "xyz",
      });
    });

    it("parses negative numbers", () => {
      const args = parseArgs(["--concurrency", "-2", "--chunk-size", "-64"]);
      expect(args).toEqual({
        concurrency: -2,
        "chunk-size": -64,
      });
    });
  });

  describe("validateIntegerFlag", () => {
    it("accepts valid positive integers", () => {
      expect(validateIntegerFlag("from", 1)).toBe(1);
      expect(validateIntegerFlag("to", 100)).toBe(100);
      expect(validateIntegerFlag("chunk-size", 64)).toBe(64);
    });

    it("rejects non-numeric values naming the flag and value", () => {
      expect(() => validateIntegerFlag("from", "abc")).toThrow(
        '--from must be a whole number of at least 1 (got "abc").',
      );
      expect(() => validateIntegerFlag("from", true)).toThrow(
        "--from must be a whole number of at least 1 (got (missing value)).",
      );
    });

    it("rejects non-integer decimals", () => {
      expect(() => validateIntegerFlag("from", 10.5)).toThrow(
        "--from must be a whole number of at least 1 (got 10.5).",
      );
    });

    it("rejects non-safe or infinite integers", () => {
      expect(() => validateIntegerFlag("to", 1e99)).toThrow(
        "--to must be a whole number of at least 1 (got 1e+99).",
      );
      expect(() => validateIntegerFlag("to", Infinity)).toThrow(
        "--to must be a whole number of at least 1 (got Infinity).",
      );
    });

    it("rejects numbers below min", () => {
      expect(() => validateIntegerFlag("concurrency", -2)).toThrow(
        "--concurrency must be a whole number of at least 1 (got -2).",
      );
      expect(() => validateIntegerFlag("chunk-size", -64)).toThrow(
        "--chunk-size must be a whole number of at least 1 (got -64).",
      );
      expect(() => validateIntegerFlag("from", 0)).toThrow(
        "--from must be a whole number of at least 1 (got 0).",
      );
    });

    it("enforces optional max limit", () => {
      expect(validateIntegerFlag("concurrency", MAX_CONCURRENCY, { max: MAX_CONCURRENCY })).toBe(
        MAX_CONCURRENCY,
      );
      expect(() =>
        validateIntegerFlag("concurrency", MAX_CONCURRENCY + 1, { max: MAX_CONCURRENCY }),
      ).toThrow(`--concurrency must be at most ${MAX_CONCURRENCY} (got ${MAX_CONCURRENCY + 1}).`);
    });
  });

  describe("validateBackfillArgs", () => {
    it("requires both --from and --to", () => {
      expect(() => validateBackfillArgs({})).toThrow("--from and --to are required.");
      expect(() => validateBackfillArgs({ from: 1 })).toThrow("--from and --to are required.");
      expect(() => validateBackfillArgs({ to: 10 })).toThrow("--from and --to are required.");
    });

    it("rejects non-numeric --from or --to", () => {
      expect(() => validateBackfillArgs({ from: "abc", to: 10 })).toThrow(
        '--from must be a whole number of at least 1 (got "abc").',
      );
      expect(() => validateBackfillArgs({ from: true, to: 10 })).toThrow(
        "--from must be a whole number of at least 1 (got (missing value)).",
      );
      expect(() => validateBackfillArgs({ from: 10.5, to: 20 })).toThrow(
        "--from must be a whole number of at least 1 (got 10.5).",
      );
      expect(() => validateBackfillArgs({ from: 1, to: 1e99 })).toThrow(
        "--to must be a whole number of at least 1 (got 1e+99).",
      );
    });

    it("rejects when from >= to", () => {
      expect(() => validateBackfillArgs({ from: 10, to: 5 })).toThrow(
        "--from must be less than --to (got --from 10, --to 5).",
      );
      expect(() => validateBackfillArgs({ from: 10, to: 10 })).toThrow(
        "--from must be less than --to (got --from 10, --to 10).",
      );
    });

    it("rejects invalid --chunk-size and --concurrency", () => {
      expect(() => validateBackfillArgs({ from: 1, to: 10, "chunk-size": -64 })).toThrow(
        "--chunk-size must be a whole number of at least 1 (got -64).",
      );
      expect(() => validateBackfillArgs({ from: 1, to: 10, "chunk-size": 0 })).toThrow(
        "--chunk-size must be a whole number of at least 1 (got 0).",
      );
      expect(() => validateBackfillArgs({ from: 1, to: 10, concurrency: -2 })).toThrow(
        "--concurrency must be a whole number of at least 1 (got -2).",
      );
      expect(() => validateBackfillArgs({ from: 1, to: 10, concurrency: 0 })).toThrow(
        "--concurrency must be a whole number of at least 1 (got 0).",
      );
      expect(() =>
        validateBackfillArgs({ from: 1, to: 10, concurrency: MAX_CONCURRENCY + 10 }),
      ).toThrow(`--concurrency must be at most ${MAX_CONCURRENCY} (got ${MAX_CONCURRENCY + 10}).`);
    });

    it("returns clean validated arguments with valid inputs", () => {
      const result = validateBackfillArgs({
        from: 100,
        to: 200,
        "chunk-size": 32,
        concurrency: 8,
        force: true,
        network: "testnet",
        contracts: "C1,C2",
      });

      expect(result).toEqual({
        from: 100,
        to: 200,
        chunkSize: 32,
        concurrency: 8,
        force: true,
        network: "testnet",
        contracts: ["C1", "C2"],
      });
    });

    it("defaults optional fields when not supplied", () => {
      const result = validateBackfillArgs({ from: 1, to: 10 });
      expect(result).toEqual({
        from: 1,
        to: 10,
        chunkSize: undefined,
        concurrency: undefined,
        force: false,
        network: undefined,
        contracts: undefined,
      });
    });
  });

  describe("main CLI execution", () => {
    let mockExit: jest.SpyInstance;
    let mockConsoleError: jest.SpyInstance;

    beforeEach(() => {
      mockExit = jest.spyOn(process, "exit").mockImplementation((code?: number | string | null | undefined) => {
        throw new Error(`process.exit(${code})`);
      });
      mockConsoleError = jest.spyOn(console, "error").mockImplementation(() => undefined);
    });

    afterEach(() => {
      mockExit.mockRestore();
      mockConsoleError.mockRestore();
    });

    it("exits with 1 on unknown command", async () => {
      await expect(main(["unknown"])).rejects.toThrow("process.exit(1)");
      expect(mockConsoleError).toHaveBeenCalledWith("Unknown command: unknown\n");
      expect(mockConsoleError).toHaveBeenCalledWith(USAGE);
    });

    it("exits with 1 and usage when --from and --to are missing", async () => {
      await expect(main(["backfill"])).rejects.toThrow("process.exit(1)");
      expect(mockConsoleError).toHaveBeenCalledWith("ERROR: --from and --to are required.\n");
      expect(mockConsoleError).toHaveBeenCalledWith(USAGE);
      expect(mockRunBackfill).not.toHaveBeenCalled();
    });

    it("exits with 1 on bad numeric input naming the flag and value", async () => {
      await expect(main(["backfill", "--from", "abc", "--to", "10"])).rejects.toThrow(
        "process.exit(1)",
      );
      expect(mockConsoleError).toHaveBeenCalledWith(
        'ERROR: --from must be a whole number of at least 1 (got "abc").\n',
      );
      expect(mockConsoleError).toHaveBeenCalledWith(USAGE);

      await expect(main(["backfill", "--from", "1", "--to", "10", "--concurrency", "-2"])).rejects.toThrow(
        "process.exit(1)",
      );
      expect(mockConsoleError).toHaveBeenCalledWith(
        "ERROR: --concurrency must be a whole number of at least 1 (got -2).\n",
      );

      await expect(main(["backfill", "--from", "1", "--to", "10", "--chunk-size", "-64"])).rejects.toThrow(
        "process.exit(1)",
      );
      expect(mockConsoleError).toHaveBeenCalledWith(
        "ERROR: --chunk-size must be a whole number of at least 1 (got -64).\n",
      );

      await expect(main(["backfill", "--from", "10.5", "--to", "20"])).rejects.toThrow(
        "process.exit(1)",
      );
      expect(mockConsoleError).toHaveBeenCalledWith(
        "ERROR: --from must be a whole number of at least 1 (got 10.5).\n",
      );

      await expect(main(["backfill", "--from", "10", "--to", "5"])).rejects.toThrow(
        "process.exit(1)",
      );
      expect(mockConsoleError).toHaveBeenCalledWith(
        "ERROR: --from must be less than --to (got --from 10, --to 5).\n",
      );

      expect(mockRunBackfill).not.toHaveBeenCalled();
    });

    it("calls runBackfill with parsed arguments when valid", async () => {
      await main(["backfill", "--from", "10", "--to", "50", "--chunk-size", "16", "--concurrency", "2"]);

      expect(mockRunBackfill).toHaveBeenCalledTimes(1);
      expect(mockRunBackfill).toHaveBeenCalledWith(
        expect.objectContaining({
          fromLedger: 10,
          toLedger: 50,
          chunkSize: 16,
          concurrency: 2,
          force: false,
        }),
      );
    });
  });
});
