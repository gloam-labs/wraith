/**
 * Tests for production Docker image hardening and security configuration (#390).
 *
 * Verifies that:
 * 1. Dockerfile runs as a non-root user (USER node).
 * 2. Dockerfile installs production-only dependencies via `npm ci --omit=dev`.
 * 3. Dockerfile defines a working HEALTHCHECK against /healthz.
 * 4. Dockerfile sets NODE_ENV=production.
 * 5. .dockerignore exists and shields secrets (.env*) and build context (.git, node_modules, dist).
 * 6. package.json maintains prisma in dependencies and excludes it from devDependencies.
 * 7. tsconfig.build.json exists and excludes test suites from the production build artifact.
 * 8. Production source code under src/ does not import packages from devDependencies.
 */

import { readFileSync, existsSync } from "fs";
import path from "path";

const ROOT = path.join(__dirname, "../..");
const DOCKERFILE_PATH = path.join(ROOT, "Dockerfile");
const DOCKERIGNORE_PATH = path.join(ROOT, ".dockerignore");
const PACKAGE_JSON_PATH = path.join(ROOT, "package.json");
const TSCONFIG_BUILD_PATH = path.join(ROOT, "tsconfig.build.json");

const read = (file: string): string => readFileSync(file, "utf-8").split("\r\n").join("\n");

describe("Dockerfile production hardening (#390)", () => {
  const dockerfile = read(DOCKERFILE_PATH);

  it("exists at project root", () => {
    expect(existsSync(DOCKERFILE_PATH)).toBe(true);
  });

  it("runs the container as non-root user 'node'", () => {
    expect(dockerfile).toMatch(/^USER\s+node\b/m);
    expect(dockerfile).toMatch(/chown\s+-R\s+node:node\s+\/app/);
  });

  it("omits dev dependencies in runner stage via npm ci --omit=dev", () => {
    expect(dockerfile).toMatch(/npm\s+ci\s+--omit=dev/);
  });

  it("configures NODE_ENV=production and default PORT in the runner stage", () => {
    expect(dockerfile).toMatch(/^ENV\s+NODE_ENV=production\b/m);
    expect(dockerfile).toMatch(/^ENV\s+PORT=\d+\b/m);
  });

  it("includes a HEALTHCHECK instruction querying /healthz", () => {
    expect(dockerfile).toMatch(/^HEALTHCHECK\b/m);
    expect(dockerfile).toMatch(/\/healthz/);
    expect(dockerfile).toMatch(/wget\b/);
  });
});

describe(".dockerignore configuration (#390)", () => {
  it("exists at project root", () => {
    expect(existsSync(DOCKERIGNORE_PATH)).toBe(true);
  });

  it("prevents repository metadata and sensitive environment files from entering build context", () => {
    const dockerignore = read(DOCKERIGNORE_PATH);
    const rules = dockerignore.split("\n").map((l) => l.trim()).filter(Boolean);

    expect(rules).toContain(".git");
    expect(rules).toContain("node_modules");
    expect(rules).toContain("dist");
    expect(rules).toContain(".env*");
    expect(rules).toContain("!.env.example");
    expect(rules).toContain("coverage");
    expect(rules).toContain("tests");
  });
});

describe("package.json and build configuration (#390)", () => {
  const pkg = JSON.parse(read(PACKAGE_JSON_PATH));

  it("places prisma in runtime dependencies for container boot schema sync", () => {
    expect(pkg.dependencies).toHaveProperty("prisma");
    expect(pkg.devDependencies).not.toHaveProperty("prisma");
  });

  it("uses tsconfig.build.json in the build script", () => {
    expect(pkg.scripts.build).toContain("tsconfig.build.json");
  });

  it("excludes tests from production compilation in tsconfig.build.json", () => {
    expect(existsSync(TSCONFIG_BUILD_PATH)).toBe(true);
    const tsconfigBuild = JSON.parse(read(TSCONFIG_BUILD_PATH));
    expect(tsconfigBuild.exclude).toEqual(
      expect.arrayContaining([
        expect.stringContaining("__tests__"),
      ])
    );
  });

  it("ensures no devDependencies are imported by production runtime code in src/", () => {
    const devDeps = Object.keys(pkg.devDependencies);
    const fs = require("fs");

    function getFiles(dir: string): string[] {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      const files: string[] = [];
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== "__tests__") {
            files.push(...getFiles(full));
          }
        } else if (entry.isFile() && full.endsWith(".ts") && !full.endsWith(".test.ts")) {
          files.push(full);
        }
      }
      return files;
    }

    const srcFiles = getFiles(path.join(ROOT, "src"));
    const importedDevDeps: { file: string; dep: string }[] = [];

    for (const file of srcFiles) {
      const content = readFileSync(file, "utf-8");
      for (const dep of devDeps) {
        // Match import ... from "dep" or import("dep") or require("dep")
        const importRegex = new RegExp(`from\\s+["']${dep}(?:\\/.*)?["']|require\\(["']${dep}(?:\\/.*)?["']\\)|import\\(["']${dep}(?:\\/.*)?["']\\)`);
        if (importRegex.test(content)) {
          importedDevDeps.push({ file: path.relative(ROOT, file), dep });
        }
      }
    }

    expect(importedDevDeps).toEqual([]);
  });
});
