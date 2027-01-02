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

  it("scans files moved out of an allowlisted directory without treating them as renames", () => {
    const box = sandbox();
    try {
      fs.mkdirSync(path.join(box.dir, "ignored"), { recursive: true });
      box.put(".secret-scan.json", JSON.stringify({ allowFiles: ["ignored/**"] }));
      box.put("ignored/a.txt", `key = ${TOKEN}\n`);
      box.run("commit", "-q", "-m", "add allowlisted file");
      const beforeMove = box.run("rev-parse", "HEAD");
      box.run("mv", "ignored/a.txt", "moved.txt");
      const staged = spawnSync(process.execPath, [SCRIPT], { cwd: box.dir, encoding: "utf8" });
      expect(staged.status).toBe(1);
      expect(`${staged.stdout}${staged.stderr}`).toContain("moved.txt:1");

      box.run("commit", "-q", "-m", "move file");
      const ranged = box.scanHere(`${beforeMove}..HEAD`);
      expect(ranged.status).toBe(1);
      expect(ranged.out).toContain("moved.txt:1");
    } finally {
      box.done();
    }
  });

  it("fails on a range containing a commit with more than two parents", () => {
    const box = sandbox();
    try {
      box.run("switch", "-q", "-c", "s1", box.base);
      box.put("s1.txt", "one\n");
      box.run("commit", "-q", "-m", "s1");
      box.run("switch", "-q", "-c", "s2", box.base);
      box.put("s2.txt", "two\n");
      box.run("commit", "-q", "-m", "s2");
      box.run("switch", "-q", "main");
      box.put("m.txt", "main\n");
      box.run("commit", "-q", "-m", "main");
      box.run("merge", "-q", "--no-edit", "s1", "s2");
      const res = box.scanHere(`${box.base}..HEAD`);
      expect(res.status).toBe(1);
    } finally {
      box.done();
    }
  });

  it("ignores inline pragmas when --no-inline-pragmas is passed", () => {
    const box = sandbox();
    try {
      box.put("pragmas.txt", `key = ${TOKEN} // secret-scan-ok\nmail ${MAIL} // pii-ok\n`);
      box.run("commit", "-q", "-m", "add pragma lines");
      expect(box.scanHere(`${box.base}..HEAD`).status).toBe(0);
      const strict = box.scanHere(`${box.base}..HEAD`, "--no-inline-pragmas");
      expect(strict.status).toBe(1);
      expect(strict.out).toContain("pragmas.txt:1");
      expect(strict.out).toContain("pragmas.txt:2");
    } finally {
      box.done();
    }
  });

  it("exits 2 when a config file cannot be parsed as JSON", () => {
    const box = sandbox();
    try {
      box.put("clean.txt", "nothing here\n");
      box.run("commit", "-q", "-m", "clean");
      const badCfg = path.join(box.dir, "bad-config.json");
      fs.writeFileSync(badCfg, "{not json");
      expect(box.scanHere(`${box.base}..HEAD`, "--config", badCfg).status).toBe(2);

      fs.writeFileSync(path.join(box.dir, ".secret-scan.json"), "{not json");
      expect(box.scanHere(`${box.base}..HEAD`).status).toBe(2);
    } finally {
      box.done();
    }
  });

  it("unquotes quoted paths and preserves non-ASCII paths in diff scans", () => {
    const box = sandbox();
    try {
      const utf8Path = "café.txt";
      const quotedPath = 'q"uote.txt';
      box.put(utf8Path, `key = ${TOKEN}\n`);
      box.put(quotedPath, `key = ${TOKEN}\n`);
      box.run("commit", "-q", "-m", "add special filenames");
      const res = box.scanHere(`${box.base}..HEAD`);
      expect(res.status).toBe(1);
      expect(res.out).toContain(` ${utf8Path}:1`);
      expect(res.out).toContain(` ${quotedPath}:1`);
      expect(res.out).not.toContain(`"b/`);
    } finally {
      box.done();
    }
  });

  it("diffs NUL-byte files as text in staged and range scans", () => {
    const box = sandbox();
    try {
      const trackedNulFile = path.resolve(__dirname, "..", "..", "runtime/src/gateway/client-usage-store.ts");
      fs.writeFileSync(path.join(box.dir, "icon.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
      fs.writeFileSync(path.join(box.dir, "client-usage-store.ts"), fs.readFileSync(trackedNulFile));
      box.run("add", "icon.png", "client-usage-store.ts");
      expect(spawnSync(process.execPath, [SCRIPT], { cwd: box.dir, encoding: "utf8" }).status).toBe(0);
      box.run("commit", "-q", "-m", "add clean png and tracked NUL-byte ts file");
      expect(box.scanHere(`${box.base}..HEAD`).status).toBe(0);

      // Ordinary edit to a tracked file containing a literal NUL byte passes.
      const beforeEdit = box.run("rev-parse", "HEAD");
      fs.appendFileSync(path.join(box.dir, "client-usage-store.ts"), "\n// ordinary edit\n");
      box.run("add", "client-usage-store.ts");
      expect(spawnSync(process.execPath, [SCRIPT], { cwd: box.dir, encoding: "utf8" }).status).toBe(0);
      box.run("commit", "-q", "-m", "ordinary edit to NUL-byte ts file");
      expect(box.scanHere(`${beforeEdit}..HEAD`).status).toBe(0);

      // NUL-byte files holding tokens (including .png and paths ending with " and /dev/null") are caught.
      const beforeTokens = box.run("rev-parse", "HEAD");
      fs.writeFileSync(
        path.join(box.dir, "blob.png"),
        Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]), Buffer.from(` ${TOKEN}\nsecond ${TOKEN}\n`)]),
      );
      const weirdPath = "docs/a and /dev/null";
      fs.mkdirSync(path.dirname(path.join(box.dir, weirdPath)), { recursive: true });
      fs.writeFileSync(path.join(box.dir, weirdPath), Buffer.from(`prefix\x00\nkey = ${TOKEN}\n`));
      box.run("add", "blob.png", weirdPath);

      const staged = spawnSync(process.execPath, [SCRIPT], { cwd: box.dir, encoding: "utf8" });
      expect(staged.status).toBe(1);
      expect(`${staged.stdout}${staged.stderr}`).toContain("blob.png:1");
      expect(`${staged.stdout}${staged.stderr}`).toContain("blob.png:2");
      expect(`${staged.stdout}${staged.stderr}`).toContain(`${weirdPath}:2`);

      box.run("commit", "-q", "-m", "add NUL-byte files with tokens");
      const ranged = box.scanHere(`${beforeTokens}..HEAD`, "--hide-values");
      expect(ranged.status).toBe(1);
      expect(ranged.out).toContain("blob.png:1");
      expect(ranged.out).toContain("blob.png:2");
      expect(ranged.out).toContain(`${weirdPath}:2`);
      expect(ranged.out).toContain("rule=github-token");
    } finally {
      box.done();
    }
  });

  it("scans commit messages with structured rules while skipping generic-secret and emails", () => {
    const box = sandbox();
    try {
      const genericMsg = `fix(auth): clear ${["auth", "token"].join("_")}=${["k9m2p5q8", "r1s4t7v0"].join("")} on reset`;
      box.put("a.txt", "clean\n");
      box.run("commit", "-q", "-m", `${genericMsg}\n\nSigned-off-by: Contributor <${MAIL}>`);
      expect(box.scanHere(`${box.base}..HEAD`).status).toBe(0);

      const beforeMsg = box.run("rev-parse", "HEAD");
      box.put("b.txt", "clean\n");
      box.run("commit", "-q", "-m", `chore: include ${TOKEN}`);
      const res = box.scanHere(`${beforeMsg}..HEAD`, "--hide-values");
      expect(res.status).toBe(1);
      expect(res.out).toContain("<commit-message>:1");
      expect(res.out).toContain("rule=github-token");
      expect(res.out).not.toContain("ghp_");
    } finally {
      box.done();
    }
  });
});
