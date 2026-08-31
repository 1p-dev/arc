import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const updatePath = path.join(repoRoot, "easyclaw", "assets", "version-updates", "2026", "0.3.145.md");
const helperPath = path.join(
  repoRoot,
  "easyclaw",
  "assets",
  "version-updates",
  "2026",
  "0.3.145",
  "find-oversized-notes.mjs",
);

describe("0.3.145 notes cleanup update", () => {
  it("ships a passing recursive discovery helper", () => {
    const result = JSON.parse(
      execFileSync(process.execPath, [helperPath, "--self-test"], {
        encoding: "utf8",
      }),
    );

    expect(result).toMatchObject({ status: "passed" });
  });

  it("requires the authoritative instance roots instead of guessing from the shell", () => {
    const result = spawnSync(process.execPath, [helperPath], { encoding: "utf8" });

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("pass --openclaw-dir and --state-dir");
  });

  it("requires complete large-file review and explains the token cost", () => {
    const update = fs.readFileSync(updatePath, "utf8");

    expect(update).toContain("find-oversized-notes.mjs");
    expect(update).toContain("system paths already injected into your base prompt");
    expect(update).toContain('--openclaw-dir "<injected .openclaw directory>"');
    expect(update).toContain('--state-dir "<injected State dir>"');
    expect(update).toContain("protected runtime-principal directory");
    expect(update).toContain("every regular file named exactly `NOTES.md`");
    expect(update).toContain("20,480 bytes");
    expect(update).toContain("summarise every chunk in order");
    expect(update).toContain("Never use lazy or partial coverage");
    expect(update).toContain("Those notes use extra tokens");
    expect(update).toContain("<discovery-id>.md");
  });
});
