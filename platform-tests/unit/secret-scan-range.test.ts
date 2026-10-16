/**
 * `scripts/secret-scan.mjs --range`: the hand audit of a span of history. The
 * scan itself runs only in the pre-commit hook; there is no CI copy.
 *
 * The contract: the lines each commit in the range ADDS are scanned, one commit
 * at a time, so a secret added and removed inside the range is still found (it
 * is in the history), and a match that was already in the history before the
 * range never fails it. A range git cannot read is an error, never an empty
 * pass. Driven against a throwaway repository with the real script.
 *
 * The token below is assembled at run time so this file does not itself carry
 * one for the pre-commit hook to find.
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const SCRIPT = path.resolve(__dirname, "..", "..", "scripts", "secret-scan.mjs");
const TOKEN = `ghp_${"A1b2C3d4".repeat(5)}`;

let repo: string;
const commits: Record<string, string> = {};

function git(...args: string[]): string {
  return execFileSync(
    "git",
    [
      "-c",
      "user.name=Secret Scan Test",
      "-c",
      "user.email=scan@example.com",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      ...args,
    ],
    { cwd: repo, encoding: "utf8" },
  ).trim();
}

function commit(name: string, file: string, content: string): void {
  fs.writeFileSync(path.join(repo, file), content);
  git("add", file);
  git("commit", "-q", "-m", name);
  commits[name] = git("rev-parse", "HEAD");
}

function scan(range: string) {
  const result = spawnSync(process.execPath, [SCRIPT, "--range", range], { cwd: repo, encoding: "utf8" });
  return { status: result.status, out: `${result.stdout}${result.stderr}` };
}

beforeAll(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "secret-scan-range-"));
  git("init", "-q", "-b", "main");
  commit("base", "notes.txt", "nothing to see\n");
  commit("adds", "config.txt", `github = ${TOKEN}\n`);
  commit("removes", "config.txt", "github = moved to the vault\n");
  commit("clean", "notes.txt", "nothing to see\nstill nothing\n");
});

afterAll(() => {
  fs.rmSync(repo, { recursive: true, force: true });
});

describe("secret-scan --range", () => {
  it("finds a secret a commit in the range added, even though a later commit removed it", () => {
    const { status, out } = scan(`${commits.base}..${commits.clean}`);
    expect(status).toBe(1);
    expect(out).toContain("3 commit(s)");
    expect(out).toContain(`${commits.adds.slice(0, 12)} config.txt:1`);
    expect(out).toContain("GitHub token");
    // Masked in the report, never printed whole.
    expect(out).not.toContain(TOKEN);
  });

  it("passes a range whose commits add nothing, although the secret is in the history before it", () => {
    const { status, out } = scan(`${commits.adds}..${commits.clean}`);
    expect(status).toBe(0);
    expect(out).toContain("2 commit(s)");
  });

  it("passes an empty range (control: the scan reads a range and says how many commits)", () => {
    const { status, out } = scan(`${commits.clean}..${commits.clean}`);
    expect(status).toBe(0);
    expect(out).toContain("0 commit(s)");
  });

  it("refuses a range git cannot read, and a missing one, rather than passing them", () => {
    expect(scan(`${"0".repeat(40)}..${commits.clean}`).status).toBe(2);
    const missing = spawnSync(process.execPath, [SCRIPT, "--range"], { cwd: repo, encoding: "utf8" });
    expect(missing.status).toBe(2);
  });
});
