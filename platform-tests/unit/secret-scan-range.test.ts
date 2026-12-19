/**
 * `scripts/secret-scan.mjs --range`: the hand audit of a span of history, and
 * the public CI step in `.github/workflows/pr-check-public.yml`, which adds
 * `--config` (the base commit's allowlist) and `--hide-values` (no fragment of
 * a found value in a public log).
 *
 * The contract: the lines each commit in the range ADDS are scanned, one commit
 * at a time, so a secret added and removed inside the range is still found (it
 * is in the history), and a match that was already in the history before the
 * range never fails it. A range git cannot read is an error, never an empty
 * pass. Driven against a throwaway repository with the real script.
 *
 * The token and email below are assembled at run time so this file does not itself carry
 * one for the pre-commit hook to find.
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const SCRIPT = path.resolve(__dirname, "..", "..", "scripts", "secret-scan.mjs");
const TOKEN = `ghp_${"A1b2C3d4".repeat(5)}`;
const MAIL = ["somebody", "real-company.io"].join("@");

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

function scan(range: string, ...extra: string[]) {
  const result = spawnSync(process.execPath, [SCRIPT, "--range", range, ...extra], { cwd: repo, encoding: "utf8" });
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

  it("with --hide-values names commit, file, line, rule and fingerprint, and no part of the value", () => {
    const { status, out } = scan(`${commits.base}..${commits.clean}`, "--hide-values");
    expect(status).toBe(1);
    expect(out).toContain(`${commits.adds.slice(0, 12)} config.txt:1  [GitHub token]`);
    expect(out).toMatch(/rule=github-token {3}fingerprint=[0-9a-f]{12}/);
    // Neither the masked head ("ghp_…") nor the masked tail of the token.
    expect(out).not.toContain("ghp_");
    expect(out).not.toContain(`${TOKEN.slice(-2)}   fingerprint`);
    expect(out).not.toContain("…");
    // Control: without the flag the masked fragment is printed.
    expect(scan(`${commits.base}..${commits.clean}`).out).toContain("ghp_…");
  });

  it("with --config reads that allowlist, not the checkout's own .secret-scan.json", () => {
    const fp = /fingerprint=([0-9a-f]{12})/.exec(scan(`${commits.base}..${commits.clean}`).out)?.[1];
    expect(fp).toMatch(/^[0-9a-f]{12}$/);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "secret-scan-config-"));
    try {
      const allowing = path.join(dir, "allowing.json");
      const empty = path.join(dir, "empty.json");
      fs.writeFileSync(allowing, JSON.stringify({ allowFingerprints: [fp] }));
      fs.writeFileSync(empty, "{}");
      // The checkout's own allowlist clears the finding (as a PR could make it do) ...
      fs.writeFileSync(path.join(repo, ".secret-scan.json"), JSON.stringify({ allowFingerprints: [fp] }));
      expect(scan(`${commits.base}..${commits.clean}`).status).toBe(0);
      // ... but a named config without it still fails, and a named one with it passes.
      expect(scan(`${commits.base}..${commits.clean}`, "--config", empty).status).toBe(1);
      expect(scan(`${commits.base}..${commits.clean}`, `--config=${allowing}`).status).toBe(0);
      // A named config that is missing, or no path at all, is an error, never the defaults.
      expect(scan(`${commits.base}..${commits.clean}`, "--config", path.join(dir, "missing.json")).status).toBe(2);
      expect(scan(`${commits.base}..${commits.clean}`, "--config").status).toBe(2);
    } finally {
      fs.rmSync(path.join(repo, ".secret-scan.json"), { force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** A throwaway repository of its own, for a history the shared one cannot hold. */
function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "secret-scan-range-case-"));
  const run = (...args: string[]) =>
    execFileSync(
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
      { cwd: dir, encoding: "utf8" },
    ).trim();
  const put = (file: string, content: string) => {
    fs.writeFileSync(path.join(dir, file), content);
    run("add", file);
  };
  const scanHere = (range: string, ...extra: string[]) => {
    const result = spawnSync(process.execPath, [SCRIPT, "--range", range, ...extra], { cwd: dir, encoding: "utf8" });
    return { status: result.status, out: `${result.stdout}${result.stderr}` };
  };
  run("init", "-q", "-b", "main");
  put("notes.txt", "one\ntwo\nthree\n");
  run("commit", "-q", "-m", "base");
  const base = run("rev-parse", "HEAD");
  return { dir, run, put, scanHere, base, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

describe("secret-scan --range cannot be talked out of a line", () => {
  it("scans the lines a merge commit's conflict resolution adds, and passes a clean merge", () => {
    const box = sandbox();
    try {
      box.run("switch", "-q", "-c", "side");
      box.put("notes.txt", "one\nside\nthree\n");
      box.run("commit", "-q", "-m", "side");
      box.run("switch", "-q", "main");
      box.put("notes.txt", "one\nmain\nthree\n");
      box.run("commit", "-q", "-m", "main");
      const mainTip = box.run("rev-parse", "HEAD");
      // The merge stops on the conflict; its resolution adds the token.
      expect(() => box.run("merge", "-q", "side")).toThrow();
      box.put("notes.txt", `one\nkey = ${TOKEN}\nthree\n`);
      box.run("commit", "-q", "--no-edit");
      const merge = box.run("rev-parse", "HEAD");
      const { status, out } = box.scanHere(`${box.base}..${merge}`);
      expect(status).toBe(1);
      expect(out).toContain(`${merge.slice(0, 12)} notes.txt:2`);

      // Control: a clean merge of the same history adds nothing to scan.
      box.run("switch", "-q", "-c", "clean", mainTip);
      box.run("switch", "-q", "-c", "other", box.base);
      box.put("other.txt", "nothing\n");
      box.run("commit", "-q", "-m", "other");
      box.run("switch", "-q", "clean");
      box.run("merge", "-q", "--no-edit", "other");
      expect(box.scanHere(`${box.base}..HEAD`).status).toBe(0);
    } finally {
      box.done();
    }
  });

  it("scans an added line that reads like a diff header, and the lines after it", () => {
    const box = sandbox();
    try {
      box.put("spoof.txt", `++ /dev/null\nkey = ${TOKEN}\n`);
      box.run("commit", "-q", "-m", "spoof");
      const { status, out } = box.scanHere(`${box.base}..HEAD`);
      expect(status).toBe(1);
      expect(out).toContain("spoof.txt:2");
    } finally {
      box.done();
    }
  });

  it("ignores a .gitattributes in the range that marks the file -diff", () => {
    const box = sandbox();
    try {
      box.put(".gitattributes", "leak.txt -diff\n");
      box.put("leak.txt", `key = ${TOKEN}\n`);
      box.run("commit", "-q", "-m", "hidden");
      const { status, out } = box.scanHere(`${box.base}..HEAD`);
      expect(status).toBe(1);
      expect(out).toContain("leak.txt:1");
    } finally {
      box.done();
    }
  });

  it("lets pii-ok clear an email only, never a secret on the same line", () => {
    const box = sandbox();
    try {
      box.put("pii.txt", `key = ${TOKEN} // pii-ok\nmail ${MAIL} // pii-ok\n`);
      box.run("commit", "-q", "-m", "pragmas");
      const { status, out } = box.scanHere(`${box.base}..HEAD`, "--hide-values");
      expect(status).toBe(1);
      expect(out).toContain("pii.txt:1  [GitHub token]");
      expect(out).not.toContain("pii.txt:2");
    } finally {
      box.done();
    }
  });

  it("with --hide-values keeps an email's address and domain out of the report", () => {
    const box = sandbox();
    try {
      box.put("mail.txt", `write to ${MAIL}\n`);
      box.run("commit", "-q", "-m", "mail");
      const { status, out } = box.scanHere(`${box.base}..HEAD`, "--hide-values");
      expect(status).toBe(1);
      expect(out).toContain("mail.txt:1  [email address (PII)]");
      expect(out).toMatch(/rule=email {3}fingerprint=[0-9a-f]{12}/);
      expect(out).not.toContain("real-company");
      expect(out).not.toContain("somebody");
    } finally {
      box.done();
    }
  });
});
