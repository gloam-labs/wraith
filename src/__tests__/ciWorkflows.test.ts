import { readFileSync, readdirSync } from "fs";
import path from "path";

const ROOT = path.join(__dirname, "../..");
const WORKFLOWS_DIR = path.join(ROOT, ".github/workflows");
const DEPENDABOT_PATH = path.join(ROOT, ".github/dependabot.yml");

describe("CI workflows and dependabot configuration (#391)", () => {
  it("does not fall back from npm ci to npm install in active workflows", () => {
    const files = readdirSync(WORKFLOWS_DIR).filter(
      (f) => f.endsWith(".yml") && f !== "load.yml" && f !== "canary.yml",
    );

    for (const file of files) {
      const content = readFileSync(path.join(WORKFLOWS_DIR, file), "utf-8");
      expect(content).not.toMatch(/npm\s+ci\s*\|\|\s*npm\s+install/);
    }
  });

  it("pins GitHub actions in ci.yml by full commit SHA with a version comment", () => {
    const ciContent = readFileSync(path.join(WORKFLOWS_DIR, "ci.yml"), "utf-8");
    const usesLines = ciContent
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("- uses:"));

    expect(usesLines.length).toBeGreaterThan(0);
    for (const line of usesLines) {
      // Must match format: - uses: org/action@40hex # v...
      expect(line).toMatch(
        /^- uses:\s+[\w-]+\/[\w-]+@[0-9a-f]{40}\s+#\s+v[\w.-]+$/,
      );
    }
  });

  it("verifies package-lock.json integrity after npm ci in ci.yml", () => {
    const ciContent = readFileSync(path.join(WORKFLOWS_DIR, "ci.yml"), "utf-8");
    expect(ciContent).toContain("run: npm ci");
    expect(ciContent).toContain("run: git diff --exit-code package-lock.json");
  });

  it("runs unit tests without --if-present in ci.yml", () => {
    const ciContent = readFileSync(path.join(WORKFLOWS_DIR, "ci.yml"), "utf-8");
    expect(ciContent).not.toContain("--if-present");
  });

  it("extends dependabot.yml to cover npm (/ and /cli), github-actions, and docker", () => {
    const dependabotContent = readFileSync(DEPENDABOT_PATH, "utf-8");

    expect(dependabotContent).toMatch(/package-ecosystem:\s*"github-actions"/);
    expect(dependabotContent).toMatch(/package-ecosystem:\s*"docker"/);
    expect(dependabotContent).toMatch(/directory:\s*"\/"/);
    expect(dependabotContent).toMatch(/directory:\s*"\/cli"/);
  });
});
