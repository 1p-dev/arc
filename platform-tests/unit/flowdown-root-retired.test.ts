/**
 * Root `flowdown/` is retired and lives under `runtime/assets/flowdown/` as
 * bundled runtime content (D-5da520d98636, T-293f6d0c476b).
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  resolvePlayerOneBundledFlowdownDir,
  resolvePlayerOneFlowdownCliPath,
  resolvePlayerOneFlowdownRuntimeJsDir,
} from "../../runtime/src/canon/bundled-content-dir.js";

const repoRoot = path.resolve(__dirname, "..", "..");
const read = (file: string): string => readFileSync(path.join(repoRoot, file), "utf8");

function operativeLines(text: string): string[] {
  return text
    .split("\n")
    .filter((line) => !/^\s*(#|\/\/|\*|<!--)/u.test(line))
    .filter((line) => line.trim().length > 0);
}

describe("root flowdown/ is folded into runtime/assets/flowdown/", () => {
  it("tracks no files under root flowdown/", () => {
    const tracked = execFileSync("git", ["-C", repoRoot, "ls-files", "flowdown"], {
      maxBuffer: 8 * 1024 * 1024,
    })
      .toString("utf8")
      .split("\n")
      .filter(Boolean);
    expect(tracked).toEqual([]);
  });

  it("drops COPY flowdown/ lines from Dockerfiles and the generated lint.mjs entry from .gitignore", () => {
    for (const dockerfile of ["Dockerfile", "scripts/boot-matrix/Dockerfile", "Dockerfile.ui"]) {
      const copies = operativeLines(read(dockerfile)).filter((line) => /^COPY\b/u.test(line.trim()));
      for (const line of copies) {
        expect(/(?:^|\s)flowdown\//u.test(line), `${dockerfile}: ${line.trim()}`).toBe(false);
      }
    }
    expect(read(".gitignore")).not.toContain("flowdown/runtime/lib/lint.mjs");
  });

  it("wires copy-flowdown-assets.ts into both runtime build and build:docker", () => {
    const pkg = JSON.parse(read("runtime/package.json")) as { scripts?: Record<string, string> };
    expect(pkg.scripts?.build).toContain("scripts/copy-flowdown-assets.ts");
    expect(pkg.scripts?.["build:docker"]).toContain("scripts/copy-flowdown-assets.ts");
    expect(existsSync(path.join(repoRoot, "runtime/scripts/copy-flowdown-assets.ts"))).toBe(true);
  });

  it("resolves Flowdown CLI and runtime JS through the canon bundled-content helpers", () => {
    const baseDir = resolvePlayerOneBundledFlowdownDir();
    const runtimeJs = resolvePlayerOneFlowdownRuntimeJsDir();
    const cliPath = resolvePlayerOneFlowdownCliPath();
    expect(baseDir).toBe(path.join(repoRoot, "runtime", "assets", "flowdown"));
    expect(runtimeJs).toBe(path.join(repoRoot, "runtime", "assets", "flowdown", "runtime", "js"));
    expect(cliPath).toBe(path.join(repoRoot, "runtime", "assets", "flowdown", "runtime", "cli", "flowdown.mjs"));
    expect(existsSync(path.join(runtimeJs, "flowdown-runtime.mjs"))).toBe(true);
    expect(existsSync(cliPath)).toBe(true);
  });
});
