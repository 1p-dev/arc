/**
 * Tests for `scripts/identity-scan.mjs`, `.identity-scan.json`, and its
 * pre-commit hook wiring.
 *
 * Every public structural rule gets its own isolated fixture that passes all
 * other rules (`prove-each-ci-guard-with-its-own-fixture`), and sensitive-like
 * test inputs are assembled at run time so this file never trips the scanner.
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "..", "..");
const SCRIPT = path.join(ROOT, "scripts", "identity-scan.mjs");
const PUBLIC_CONFIG = path.join(ROOT, ".identity-scan.json");

let repo: string;

function gitEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Identity Scan Test",
    GIT_AUTHOR_EMAIL: "scan@example.com",
    GIT_COMMITTER_NAME: "Identity Scan Test",
    GIT_COMMITTER_EMAIL: "scan@example.com",
    ...extra,
  };
}

function git(cwd: string, args: string[], env?: Record<string, string>): string {
  return execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    encoding: "utf8",
    env: gitEnv(env),
  }).trim();
}

function writeRel(cwd: string, rel: string, content: string): void {
  const full = path.join(cwd, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
}

function commitFile(cwd: string, rel: string, content: string, message: string, env?: Record<string, string>): string {
  writeRel(cwd, rel, content);
  git(cwd, ["add", rel], env);
  git(cwd, ["commit", "-q", "-m", message], env);
  return git(cwd, ["rev-parse", "HEAD"], env);
}

function runScan(cwd: string, args: string[], env?: Record<string, string>) {
  const result = spawnSync(process.execPath, [SCRIPT, "--no-default-private-rules", ...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      IDENTITY_SCAN_RULES: "",
      ...env,
    },
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    out: `${result.stdout ?? ""}${result.stderr ?? ""}`,
  };
}

beforeEach(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "identity-scan-test-"));
  git(repo, ["init", "-q", "-b", "main"]);
  fs.copyFileSync(PUBLIC_CONFIG, path.join(repo, ".identity-scan.json"));
  git(repo, ["add", ".identity-scan.json"]);
  git(repo, ["commit", "-q", "-m", "init public identity-scan config"]);
});

afterEach(() => {
  fs.rmSync(repo, { recursive: true, force: true });
});

describe("identity-scan public structural rules (isolated per-rule fixtures)", () => {
  const cases: Array<{ ruleId: string; rel: string; line: string }> = [
    {
      ruleId: "linux-home-path",
      rel: "docs/note.md",
      line: ["path = ", "/home/", "jdoe", "/work\n"].join(""),
    },
    {
      ruleId: "macos-home-path",
      rel: "docs/note.md",
      line: ["path = ", "/Users/", "jdoe", "/work\n"].join(""),
    },
    {
      ruleId: "windows-home-path",
      rel: "docs/note.md",
      line: ["path = ", "C:\\Users\\", "jdoe", "\\work\n"].join(""),
    },
    {
      ruleId: "operator-git-checkout-path",
      rel: "docs/note.md",
      line: ["cd ", "~/git/", "internal-repo\n"].join(""),
    },
    {
      ruleId: "stale-engram-path",
      rel: "docs/note.md",
      line: ["see ", "engram/", "concepts/overview.md\n"].join(""),
    },
    {
      ruleId: "arc-division-id",
      rel: "runtime/src/sample.ts",
      line: ['const div = "', "arc-", "a1b2c3d4e5f6", '";\n'].join(""),
    },
    {
      ruleId: "internal-workspace-id",
      rel: "runtime/src/sample.ts",
      line: ['const ws = "', "websites-workspace-", "12ab34cd", '";\n'].join(""),
    },
    {
      ruleId: "internal-backup-artifact",
      rel: ".gitignore",
      line: [".local.pc-backup-", "20260706-222652/", ".deploy-", "host.log.pc\n"].join(""),
    },
    {
      ruleId: "operator-first-name-shipped",
      rel: "runtime/assets/skills/demo/SKILL.md",
      line: ["Ask ", "Frank", " before running this.\n"].join(""),
    },
  ];

  for (const tc of cases) {
    it(`flags ${tc.ruleId} on its isolated fixture and no other rule`, () => {
      writeRel(repo, tc.rel, tc.line);
      git(repo, ["add", tc.rel]);
      const res = runScan(repo, ["--staged", "--json"]);
      expect(res.status, res.out).toBe(1);
      const parsed = JSON.parse(res.stdout) as {
        findings: Array<{ ruleId: string; rel: string }>;
      };
      const ruleIds = [...new Set(parsed.findings.map((f) => f.ruleId))];
      expect(ruleIds).toEqual([tc.ruleId]);
    });
  }

  it("does not break SSRF tests, OpenClaw migration tests, product Engram mentions, or bare Frank in code comments", () => {
    const cleanCode = [
      "// Approved by " + "Frank" + " in code comments (N1).",
      'const ssrfIps = ["10.0.0.1", "192.168.1.1", "172.16.0.1", "100.64.0.1", "169.254.169.254"];',
      'const legacy = "~/.openclaw/openclaw.json";',
      'const placeholders = ["/home/operator/app", "/home/node/.1p", "/Users/alice/work", "C:\\\\Users\\\\sam\\\\work"];',
      'const syntheticDiv = "arc-000000000000";',
      'const productName = "Engram memory curator organizes notes.";',
      'const english = "Pick a local one when remote fails.";',
      "",
    ].join("\n");
    writeRel(repo, "runtime/src/ssrf-and-migration.test.ts", cleanCode);
    git(repo, ["add", "runtime/src/ssrf-and-migration.test.ts"]);
    const res = runScan(repo, ["--staged", "--public-only"]);
    expect(res.status, res.out).toBe(0);
  });
});

describe("identity-scan private external rules, masking, and --require-private-rules", () => {
  it("loads private rules outside the repo, masks matched values by default, and enforces --require-private-rules", () => {
    const privDir = fs.mkdtempSync(path.join(os.tmpdir(), "identity-priv-rules-"));
    const privFile = path.join(privDir, "private-rules.json");
    const secretHost = ["int-node", "private-net", "test"].join(".");
    const secretCustomer = ["Acme", "PrivateCo"].join(" ");
    fs.writeFileSync(
      privFile,
      JSON.stringify({
        version: 1,
        rules: [
          {
            id: "priv-hosts",
            category: "internal-hosts",
            label: "internal host",
            literals: [secretHost],
            caseInsensitive: true,
            wordBoundary: true,
            matchCommitMessages: true,
            mask: true,
          },
          {
            id: "priv-customers",
            category: "customer-names",
            label: "customer name",
            literals: [secretCustomer],
            caseInsensitive: false,
            wordBoundary: true,
            matchCommitMessages: true,
            mask: true,
          },
        ],
      }),
      "utf8",
    );

    try {
      // Without private rules, --require-private-rules must exit 2.
      const missing = runScan(repo, ["--all", "--require-private-rules"]);
      expect(missing.status).toBe(2);

      // Missing explicit --rules file must exit 2.
      const badPath = runScan(repo, ["--all", "--rules", path.join(privDir, "does-not-exist.json")]);
      expect(badPath.status).toBe(2);

      // Stage a file containing private host + case-sensitive customer name + lowercase non-match.
      writeRel(repo, "docs/guide.md", `Connect to ${secretHost} for ${secretCustomer} or acme privateco.\n`);
      git(repo, ["add", "docs/guide.md"]);

      const masked = runScan(repo, ["--staged", "--rules", privFile, "--require-private-rules"]);
      expect(masked.status).toBe(1);
      expect(masked.out).toContain("priv-hosts");
      expect(masked.out).toContain("priv-customers");
      // Private values must NEVER print unmasked by default.
      expect(masked.out).not.toContain(secretHost);
      expect(masked.out).not.toContain(secretCustomer);

      // --show-values reveals them for local sweeping.
      const unmasked = runScan(repo, ["--staged", "--rules", privFile, "--show-values"]);
      expect(unmasked.status).toBe(1);
      expect(unmasked.out).toContain(secretHost);
      expect(unmasked.out).toContain(secretCustomer);
    } finally {
      fs.rmSync(privDir, { recursive: true, force: true });
    }
  });
});

describe("identity-scan allowlist reasons, scoping, and inline pragmas", () => {
  it("refuses allowlist entries that omit a reason, have too-short reasons, or use unscoped patterns", () => {
    const cases: Array<{ name: string; cfg: unknown; expected: string }> = [
      {
        name: "missing reason",
        cfg: { version: 1, rules: [], allowlist: { files: [{ glob: "docs/**" }] } },
        expected: "at least 8 characters",
      },
      {
        name: "too-short reason",
        cfg: { version: 1, rules: [], allowlist: { files: [{ glob: "docs/**", reason: "x" }] } },
        expected: "at least 8 characters",
      },
      {
        name: "unscoped allowlist pattern",
        cfg: {
          version: 1,
          rules: [],
          allowlist: { patterns: [{ pattern: ".*", reason: "attempt global wildcard bypass" }] },
        },
        expected: 'non-empty "rules" array',
      },
    ];
    for (const tc of cases) {
      const badCfg = path.join(repo, `bad-${tc.name.replace(/\s+/g, "-")}.json`);
      fs.writeFileSync(badCfg, JSON.stringify(tc.cfg), "utf8");
      const res = runScan(repo, ["--all", "--config", badCfg]);
      expect(res.status, tc.name).toBe(2);
      expect(res.out, tc.name).toContain(tc.expected);
    }
  });

  it("scopes allowlist.files to named rule IDs and limits identity-scan-ok to its own line", () => {
    const cfg = JSON.parse(fs.readFileSync(PUBLIC_CONFIG, "utf8")) as {
      allowlist: {
        files: Array<{ glob: string; rules?: string[]; reason: string }>;
        fingerprints: Array<{ fingerprint: string; reason: string }>;
      };
    };
    cfg.allowlist.files.push({
      glob: "docs/scoped.md",
      rules: ["stale-engram-path"],
      reason: "Test fixture verifying rule-scoped file allowlist.",
    });
    fs.writeFileSync(path.join(repo, ".identity-scan.json"), JSON.stringify(cfg, null, 2));

    // docs/scoped.md:
    //   Line 1: stale-engram-path (allowed by rule-scoped file allowlist)
    //   Line 2: linux-home-path (NOT allowed by rule-scoped allowlist!)
    //   Line 3: arc-division-id (NOT allowed by rule-scoped allowlist!)
    const scopedContent = [
      "see " + "engram/" + "concepts/a.md",
      "bad " + "/home/" + "jdoe/one",
      "div " + "arc-" + "a1b2c3d4e5f6",
      "",
    ].join("\n");
    // docs/inline-pragma.md:
    //   Line 1: stale-engram-path with inline pragma (allowed on its own line)
    //   Line 2: stale-engram-path on next line (NOT cleared by line 1's pragma!)
    const pragmaContent = [
      "ok " + "engram/" + "concepts/synthetic-a.md // identity-scan-ok: synthetic example",
      "bad " + "engram/" + "concepts/synthetic-b.md",
      "",
    ].join("\n");
    writeRel(repo, "docs/scoped.md", scopedContent);
    writeRel(repo, "docs/inline-pragma.md", pragmaContent);
    git(repo, ["add", "docs/scoped.md", "docs/inline-pragma.md"]);

    const res = runScan(repo, ["--staged", "--json"]);
    expect(res.status).toBe(1);
    const parsed = JSON.parse(res.stdout) as {
      findings: Array<{ rel: string; lineNo: number; ruleId: string; fp: string }>;
    };
    expect(parsed.findings.map((f) => [f.rel, f.lineNo, f.ruleId])).toEqual([
      ["docs/inline-pragma.md", 2, "stale-engram-path"],
      ["docs/scoped.md", 2, "linux-home-path"],
      ["docs/scoped.md", 3, "arc-division-id"],
    ]);

    // Adding the exact fingerprints with reasons clears them cleanly.
    for (const f of parsed.findings) {
      cfg.allowlist.fingerprints.push({
        fingerprint: f.fp,
        reason: `Verified synthetic test fixture (${f.ruleId}).`,
      });
    }
    fs.writeFileSync(path.join(repo, ".identity-scan.json"), JSON.stringify(cfg, null, 2));
    const afterFp = runScan(repo, ["--staged"]);
    expect(afterFp.status, afterFp.out).toBe(0);
  });

  it("allows generic Engram folder layout shapes while still failing concrete dated, named, or task-id note paths", () => {
    const genericLines = [
      "Default folders: `engram/inbox/`, `engram/concepts/`, `engram/events/`, `engram/library/`.",
      "Bare prefixes without trailing slash: `engram/inbox`, `engram/concepts`, `engram/events`, `engram/library`.",
      "Placeholders: `engram/concepts/<area>/<topic>.md`, `engram/events/YYYY/MM/DD.md`, `engram/inbox/<YYYY-MM-DD>-<slug>.md`, `engram/inbox/YYYY-MM-DD-short-slug.md`.",
      "Contract files: `engram/README.md` and `engram/memory.md`.",
      "",
    ].join("\n");
    writeRel(repo, "runtime/assets/skill-data/repository-memory/SKILL.md", genericLines);
    writeRel(repo, "docs/engram-layout.md", genericLines);
    git(repo, ["add", "runtime/assets/skill-data/repository-memory/SKILL.md", "docs/engram-layout.md"]);
    const clean = runScan(repo, ["--staged", "--public-only"]);
    expect(clean.status, clean.out).toBe(0);

    // Concrete paths must fail everywhere, including inside repository-memory/SKILL.md and on lines
    // that also contain a generic folder prefix.
    const concreteCases: Array<{ name: string; rel: string; line: string }> = [
      {
        name: "dated inbox note",
        rel: "docs/note.md",
        line: ["see ", "engram/", "inbox/2026-12-14-release-notes.md\n"].join(""),
      },
      {
        name: "concrete concept topic slug",
        rel: "runtime/src/sample.ts",
        line: ["// ", "engram/", "concepts/tools/tool-policy-layering.md\n"].join(""),
      },
      {
        name: "task-id path in inbox",
        rel: "docs/task.md",
        line: ["see ", "engram/", "inbox/T-934961ddbbd1-notes.md\n"].join(""),
      },
      {
        name: "task-id path in concepts",
        rel: "runtime/assets/skill-data/repository-memory/SKILL.md",
        line: ["example: ", "engram/", "concepts/T-1214-plan.md\n"].join(""),
      },
      {
        name: "generic prefix mixed with concrete note on the same line",
        rel: "runtime/assets/skill-data/repository-memory/SKILL.md",
        line: ["from `engram/inbox/` to `", "engram/", "concepts/tools/tool-policy-layering.md`\n"].join(""),
      },
    ];

    const base = git(repo, ["rev-parse", "HEAD"]);
    for (const tc of concreteCases) {
      git(repo, ["reset", "-q", "--hard", base]);
      writeRel(repo, tc.rel, tc.line);
      git(repo, ["add", tc.rel]);
      const res = runScan(repo, ["--staged", "--public-only", "--json"]);
      expect(res.status, `${tc.name}: ${res.out}`).toBe(1);
      const parsed = JSON.parse(res.stdout) as { findings: Array<{ ruleId: string }> };
      expect(
        parsed.findings.map((f) => f.ruleId),
        tc.name,
      ).toEqual(["stale-engram-path"]);
    }
  });

  it("flags concrete Engram paths split across 4096-char and second window edges", () => {
    const firstEdge = `${"a".repeat(4096 - 16)} ${"engram/"}concepts/arc-runner-traps.md`;
    const secondEdge = `${"b".repeat(7936 - 16)} ${"engram/"}concepts/arc-runner-traps.md`;
    writeRel(repo, "docs/window-edge.md", `${firstEdge}\n${secondEdge}\n`);
    git(repo, ["add", "docs/window-edge.md"]);

    const res = runScan(repo, ["--staged", "--public-only", "--json"]);
    expect(res.status, res.out).toBe(1);
    const parsed = JSON.parse(res.stdout) as {
      findings: Array<{ lineNo: number; ruleId: string }>;
    };
    expect(parsed.findings.map((f) => [f.lineNo, f.ruleId])).toEqual([
      [1, "stale-engram-path"],
      [2, "stale-engram-path"],
    ]);
  });

  it("refuses identity-scan-ok pragmas on private-category public rules", () => {
    const lines = [
      `path = ${"/home/"}jdoe/x // identity-scan-ok: attempting machine-path bypass`,
      `const div = "${"arc-"}a1b2c3d4e5f6"; // identity-scan-ok: attempting division-id bypass`,
      `cd ${"~/git/"}internal-repo // identity-scan-ok: attempting checkout-path bypass`,
      `const ws = "${"websites-workspace-"}12ab34cd"; // identity-scan-ok: attempting workspace-id bypass`,
      "",
    ].join("\n");
    writeRel(repo, "docs/no-pragma-bypass.md", lines);
    git(repo, ["add", "docs/no-pragma-bypass.md"]);

    const res = runScan(repo, ["--staged", "--public-only", "--json"]);
    expect(res.status, res.out).toBe(1);
    const parsed = JSON.parse(res.stdout) as {
      findings: Array<{ lineNo: number; ruleId: string }>;
    };
    expect(parsed.findings.map((f) => [f.lineNo, f.ruleId])).toEqual([
      [1, "linux-home-path"],
      [2, "arc-division-id"],
      [3, "operator-git-checkout-path"],
      [4, "internal-workspace-id"],
    ]);
  });

  it("allows only known angle-bracket Engram placeholders and flags arbitrary words", () => {
    const allowedPlaceholders = [
      "Placeholders: `engram/concepts/<topic>.md`, `engram/concepts/<area>/<topic>.md`, `engram/concepts/<path>`, `engram/inbox/<YYYY-MM-DD>-<slug>.md`.",
      "",
    ].join("\n");
    writeRel(repo, "docs/placeholders-ok.md", allowedPlaceholders);
    git(repo, ["add", "docs/placeholders-ok.md"]);
    const okRes = runScan(repo, ["--staged", "--public-only"]);
    expect(okRes.status, okRes.out).toBe(0);

    const base = git(repo, ["rev-parse", "HEAD"]);
    const disallowedCases: Array<{ name: string; line: string }> = [
      {
        name: "arbitrary concept placeholder word",
        line: `see ${"engram/"}concepts/<arc-runner-traps>.md\n`,
      },
      {
        name: "arbitrary nested concept placeholder word",
        line: `see ${"engram/"}concepts/<area>/<arc-runner-traps>.md\n`,
      },
      {
        name: "arbitrary inbox placeholder word",
        line: `see ${"engram/"}inbox/<YYYY-MM-DD>-<arc-runner-traps>.md\n`,
      },
    ];
    for (const tc of disallowedCases) {
      git(repo, ["reset", "-q", "--hard", base]);
      writeRel(repo, "docs/placeholders-bad.md", tc.line);
      git(repo, ["add", "docs/placeholders-bad.md"]);
      const res = runScan(repo, ["--staged", "--public-only", "--json"]);
      expect(res.status, `${tc.name}: ${res.out}`).toBe(1);
      const parsed = JSON.parse(res.stdout) as { findings: Array<{ ruleId: string }> };
      expect(
        parsed.findings.map((f) => f.ruleId),
        tc.name,
      ).toEqual(["stale-engram-path"]);
    }
  });

  it("allows the generated SDK baseline's bare lock-path record through the generic Engram pattern alone", () => {
    const baselineRel = "runtime/.generated/plugin-sdk-api-baseline.jsonl";
    const lockPath = ["engram", "inbox"].join("/");
    const record = (name: string, value: string) =>
      JSON.stringify({ declaration: `export const ${name}: readonly ["${value}"];`, sourceLine: 71 }) + "\n";

    // The shipped config has no fingerprint or file entry for the baseline, so the generic Engram
    // layout pattern is the only thing that can allow the bare record.
    const shipped = JSON.parse(fs.readFileSync(path.join(repo, ".identity-scan.json"), "utf8")) as {
      allowlist: { files: unknown[]; fingerprints: Array<{ reason: string }> };
    };
    expect(JSON.stringify(shipped.allowlist.files)).not.toContain("plugin-sdk-api-baseline");
    expect(shipped.allowlist.fingerprints.map((f) => f.reason).join("\n")).not.toContain("SDK baseline");

    // (a) The bare record passes.
    writeRel(repo, baselineRel, record("MEMORY_SPACE_BASELINE_LOCK_PATHS", lockPath));
    git(repo, ["add", baselineRel]);
    const allowed = runScan(repo, ["--staged", "--public-only"]);
    expect(allowed.status, allowed.out).toBe(0);
    git(repo, ["commit", "-q", "-m", "baseline"]);

    const findingsFor = (rel: string, content: string) => {
      writeRel(repo, rel, content);
      git(repo, ["add", rel]);
      const res = runScan(repo, ["--staged", "--public-only", "--json"]);
      git(repo, ["reset", "-q", "--hard", "HEAD"]);
      expect(res.status, res.out).toBe(1);
      const parsed = JSON.parse(res.stdout) as { findings: Array<{ rel: string; ruleId: string; value: string }> };
      return parsed.findings.map((f) => [f.rel, f.ruleId, f.value]);
    };

    // (b) In the baseline file, a dated inbox note, a concrete concept note and another rule are still
    // flagged beside the allowed bare record. The finding's value is the rule's match (the folder
    // prefix); the whole token is what the pattern refuses.
    const concreteNote = ["engram", "inbox", "2026-12-15-some-note.md"].join("/");
    const otherEngram = ["engram", "concepts"].join("/");
    const otherEngramNote = [otherEngram, "some-topic.md"].join("/");
    const homePath = ["/home", "jdoe", "work"].join("/");
    expect(
      findingsFor(
        baselineRel,
        record("A", lockPath) + record("B", concreteNote) + record("C", otherEngramNote) + record("D", homePath),
      ),
    ).toEqual([
      [baselineRel, "stale-engram-path", lockPath],
      [baselineRel, "stale-engram-path", otherEngram],
      // Home-path values are masked in output.
      [baselineRel, "linux-home-path", expect.any(String)],
    ]);

    // (c) A concrete note path in any other file is still flagged.
    for (const rel of ["runtime/.generated/other-api-baseline.jsonl", "runtime/src/memory-spaces/baseline.ts"]) {
      expect(findingsFor(rel, record("LOCK_PATHS", concreteNote))).toEqual([[rel, "stale-engram-path", lockPath]]);
    }
  });
});

describe("identity-scan --public-only, --range, and --history", () => {
  it("skips privatePaths under --all --public-only and scans them without --public-only", () => {
    const leak = "path = " + "/home/" + "jdoe/work\n";
    commitFile(repo, ["engram", "inbox", "private.md"].join("/"), leak, "private note");
    commitFile(repo, "runtime/extensions/player-one-provider/note.ts", `// ${leak}`, "cloud-only ext");

    const pubOnly = runScan(repo, ["--all", "--public-only"]);
    expect(pubOnly.status, pubOnly.out).toBe(0);

    const whole = runScan(repo, ["--all", "--json"]);
    expect(whole.status).toBe(1);
    const parsed = JSON.parse(whole.stdout) as { summary: { uniqueFiles: number } };
    expect(parsed.summary.uniqueFiles).toBe(2);
  });

  it("scans public scripts/lane-scope.py and google-antigravity under --public-only while skipping nested .claude/", () => {
    const leak = "path = " + "/home/" + "jdoe/work\n";
    commitFile(repo, "scripts/lane-scope.py", `# ${leak}`, "public ci script");
    commitFile(repo, "runtime/extensions/google-antigravity/note.ts", `// ${leak}`, "public ext");
    commitFile(repo, "ui/.claude/agents/engram.md", leak, "nested private claude dir");

    const pubOnly = runScan(repo, ["--all", "--public-only", "--json"]);
    expect(pubOnly.status, pubOnly.out).toBe(1);
    const parsed = JSON.parse(pubOnly.stdout) as { findings: Array<{ rel: string }> };
    expect(parsed.findings.map((f) => f.rel).toSorted()).toEqual([
      "runtime/extensions/google-antigravity/note.ts",
      "scripts/lane-scope.py",
    ]);
  });

  it("catches leaks in --range diffs and commit messages, and rejects unreadable ranges", () => {
    const base = commitFile(repo, "notes.txt", "clean base\n", "base commit");
    const adds = commitFile(repo, "config.txt", "path = " + "/home/" + "jdoe/app\n", "add host path");
    commitFile(repo, "config.txt", "path = /home/operator/app\n", "scrub host path");
    const badMsg = commitFile(repo, "notes.txt", "clean update\n", "sync from " + "~/git/" + "secret-repo");

    // Added-then-removed leak inside range is still caught.
    const fullRange = runScan(repo, ["--range", `${base}..${badMsg}`, "--json"]);
    expect(fullRange.status).toBe(1);
    const parsed = JSON.parse(fullRange.stdout) as {
      findings: Array<{ ruleId: string; rel: string; commit?: string }>;
    };
    expect(parsed.findings.some((f) => f.ruleId === "linux-home-path" && f.rel === "config.txt")).toBe(true);
    expect(parsed.findings.some((f) => f.ruleId === "operator-git-checkout-path" && f.rel === "<commit-message>")).toBe(
      true,
    );

    // Clean diff-only check with --no-messages after the bad commit passes.
    const cleanAfter = runScan(repo, ["--range", `${adds}..${badMsg}`, "--no-messages"]);
    expect(cleanAfter.status, cleanAfter.out).toBe(0);

    // Unreadable range exits 2.
    expect(runScan(repo, ["--range", `${"0".repeat(40)}..HEAD`]).status).toBe(2);
  });

  it("scans all reachable blobs, commit messages, and author metadata in --history mode", () => {
    const privDir = fs.mkdtempSync(path.join(os.tmpdir(), "identity-hist-rules-"));
    const privFile = path.join(privDir, "priv.json");
    const privEmail = ["person", "private-corp.invalid"].join("@");
    fs.writeFileSync(
      privFile,
      JSON.stringify({
        version: 1,
        rules: [
          {
            id: "priv-emails",
            category: "personal-emails",
            label: "personal email",
            literals: [privEmail],
            caseInsensitive: true,
            wordBoundary: false,
            matchCommitMessages: true,
            matchAuthorMeta: true,
            mask: true,
          },
        ],
      }),
      "utf8",
    );

    try {
      commitFile(repo, "ephemeral.txt", "home = " + "/home/" + "jdoe/tmp\n", "temp leak");
      git(repo, ["rm", "-q", "ephemeral.txt"]);
      git(repo, ["commit", "-q", "-m", "remove ephemeral"], {
        GIT_AUTHOR_EMAIL: privEmail,
        GIT_COMMITTER_EMAIL: privEmail,
      });

      // Working tree is clean now, so --all passes...
      const treeScan = runScan(repo, ["--all", "--rules", privFile]);
      expect(treeScan.status, treeScan.out).toBe(0);

      // ...but --history catches BOTH the deleted blob AND the commit author metadata!
      const histScan = runScan(repo, ["--history", "--rules", privFile, "--json"]);
      expect(histScan.status).toBe(1);
      const parsed = JSON.parse(histScan.stdout) as {
        stats: { commitsScanned: number; blobsScanned: number };
        findings: Array<{ ruleId: string; rel: string; blob?: string; commit?: string }>;
      };
      expect(parsed.stats.commitsScanned).toBeGreaterThanOrEqual(3);
      expect(parsed.stats.blobsScanned).toBeGreaterThanOrEqual(1);
      expect(parsed.findings.some((f) => f.ruleId === "linux-home-path" && f.rel === "ephemeral.txt" && f.blob)).toBe(
        true,
      );
      expect(parsed.findings.some((f) => f.ruleId === "priv-emails" && f.rel === "<commit-author>" && f.commit)).toBe(
        true,
      );
    } finally {
      fs.rmSync(privDir, { recursive: true, force: true });
    }
  });
});

describe("pre-commit hook wiring for identity-scan", () => {
  it("blocks staged identity leaks via scripts/git-hooks/pre-commit and respects IDENTITY_SCAN_DISABLE=1", () => {
    const tracked = [
      "scripts/install-git-hooks.sh",
      "scripts/git-hooks/pre-commit",
      "scripts/secret-scan.mjs",
      "scripts/identity-scan.mjs",
      ".identity-scan.json",
    ];
    for (const file of tracked) {
      const dest = path.join(repo, file);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(path.join(ROOT, file), dest);
    }
    execFileSync("sh", ["scripts/install-git-hooks.sh"], { cwd: repo, env: gitEnv() });

    writeRel(repo, "docs/bad.md", "clone at " + "~/git/" + "my-private-repo\n");
    git(repo, ["add", "docs/bad.md"]);

    const blocked = spawnSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "try commit"], {
      cwd: repo,
      encoding: "utf8",
      env: gitEnv({ IDENTITY_SCAN_RULES: "" }),
    });
    expect(blocked.status).not.toBe(0);
    expect(`${blocked.stdout}${blocked.stderr}`).toContain("identity-scan blocked this commit");

    const bypassed = spawnSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "emergency bypass"], {
      cwd: repo,
      encoding: "utf8",
      env: gitEnv({ IDENTITY_SCAN_DISABLE: "1", IDENTITY_SCAN_RULES: "" }),
    });
    expect(bypassed.status, `${bypassed.stdout}${bypassed.stderr}`).toBe(0);
  });

  it("blocks review-1294 bypasses: bare ok pragma, private-rule ok pragma, long lines, renames, merges, empty private rules, case, and shared history blobs", () => {
    const privDir = fs.mkdtempSync(path.join(os.tmpdir(), "identity-r1294-"));
    const privFile = path.join(privDir, "priv.json");
    const privHost = ["zz-private-host", "internal"].join(".");
    fs.writeFileSync(
      privFile,
      JSON.stringify({
        version: 1,
        rules: [{ id: "priv-host", literals: [privHost], matchCommitMessages: true }],
      }),
      "utf8",
    );

    try {
      const base = git(repo, ["rev-parse", "HEAD"]);

      // P2-1: bare identity-scan-ok without reason fails; inline pragma never skips private rules.
      writeRel(
        repo,
        "docs/p1.md",
        `path = ${"/home/"}jdoe/a // identity-scan-ok\nhost ${privHost} // identity-scan-ok: attempting private bypass\n`,
      );
      git(repo, ["add", "docs/p1.md"]);
      const p1 = runScan(repo, ["--staged", "--rules", privFile, "--json"]);
      expect(p1.status).toBe(1);
      const p1Rules = (JSON.parse(p1.stdout) as { findings: Array<{ ruleId: string }> }).findings.map((f) => f.ruleId);
      expect(p1Rules).toContain("linux-home-path");
      expect(p1Rules).toContain("priv-host");
      git(repo, ["reset", "-q", "--hard", base]);
      fs.rmSync(path.join(repo, "docs"), { recursive: true, force: true });

      // P2-2: literal past 5,000 characters on a single line is still caught in --range and --all.
      commitFile(repo, "docs/long.md", `${"x".repeat(5050)} ${privHost}\n`, "long line");
      expect(runScan(repo, ["--range", `${base}..HEAD`, "--rules", privFile]).status).toBe(1);
      expect(runScan(repo, ["--all", "--rules", privFile]).status).toBe(1);
      git(repo, ["reset", "-q", "--hard", base]);

      // P2-3: git mv from a privatePath to a public path is scanned in --range and --staged.
      const beforeMove = commitFile(repo, "scripts/lib/hosts.sh", `host=${privHost}\n`, "private host file");
      git(repo, ["mv", "scripts/lib/hosts.sh", "scripts/hosts.sh"]);
      expect(runScan(repo, ["--staged", "--public-only", "--rules", privFile]).status).toBe(1);
      git(repo, ["commit", "-q", "-m", "move private file to public path"]);
      expect(runScan(repo, ["--range", `${beforeMove}..HEAD`, "--public-only", "--rules", privFile]).status).toBe(1);
      git(repo, ["reset", "-q", "--hard", base]);

      // P2-4: content added only in a merge commit is caught in --range.
      git(repo, ["checkout", "-q", "-b", "side"]);
      commitFile(repo, "side.txt", "clean side\n", "side branch");
      git(repo, ["checkout", "-q", "main"]);
      commitFile(repo, "main2.txt", "clean main\n", "main branch");
      git(repo, ["merge", "-q", "--no-commit", "side"]);
      writeRel(repo, "evil.md", `host ${privHost}\n`);
      git(repo, ["add", "evil.md"]);
      git(repo, ["commit", "-q", "-m", "merge side"]);
      expect(runScan(repo, ["--range", `${base}..HEAD`, "--public-only", "--rules", privFile]).status).toBe(1);
      git(repo, ["reset", "-q", "--hard", base]);
      git(repo, ["branch", "-D", "side"]);

      // P2-5: empty or non-array private rules fail closed (exit 2) under --require-private-rules.
      const emptyFile = path.join(privDir, "empty.json");
      fs.writeFileSync(emptyFile, "{}", "utf8");
      expect(runScan(repo, ["--all", "--rules", emptyFile, "--require-private-rules"]).status).toBe(2);
      fs.writeFileSync(emptyFile, '{"rules":{"id":"x"}}', "utf8");
      expect(runScan(repo, ["--all", "--rules", emptyFile, "--require-private-rules"]).status).toBe(2);
      fs.writeFileSync(emptyFile, '{"rules":[]}', "utf8");
      expect(runScan(repo, ["--all", "--rules", emptyFile, "--require-private-rules"]).status).toBe(2);

      // P3-1: private literals default to case-insensitive when caseInsensitive is omitted.
      writeRel(repo, "docs/upper.md", `host ${privHost.toUpperCase()}\n`);
      git(repo, ["add", "docs/upper.md"]);
      expect(runScan(repo, ["--staged", "--rules", privFile]).status).toBe(1);
      git(repo, ["reset", "-q", "--hard", base]);
      fs.rmSync(path.join(repo, "docs"), { recursive: true, force: true });

      // P2-7: identical blob committed under both a privatePath and a public path is still caught by --history --public-only.
      const sharedContent = `host ${privHost}\n`;
      writeRel(repo, ["engram", "dup.md"].join("/"), sharedContent);
      writeRel(repo, "pub-dup.md", sharedContent);
      git(repo, ["add", "-A"]);
      git(repo, ["commit", "-q", "-m", "duplicate blob in private and public paths"]);
      expect(runScan(repo, ["--history", "--public-only", "--rules", privFile]).status).toBe(1);
    } finally {
      fs.rmSync(privDir, { recursive: true, force: true });
    }
  });

  it("flushes large --json output completely without truncating at pipe buffer size", () => {
    const lines = Array.from({ length: 450 }, (_, i) => `item_${i} = ${"/home/"}jdoe/dir-${i}`).join("\n") + "\n";
    writeRel(repo, "docs/many.txt", lines);
    git(repo, ["add", "docs/many.txt"]);
    const res = runScan(repo, ["--staged", "--json"]);
    expect(res.status).toBe(1);
    expect(res.stdout.length).toBeGreaterThan(70_000);
    const parsed = JSON.parse(res.stdout) as { summary: { totalFindings: number }; findings: unknown[] };
    expect(parsed.summary.totalFindings).toBe(450);
    expect(parsed.findings).toHaveLength(450);
  });

  it("tracks hunk line counts in diff scans for lines beginning with ++", () => {
    const base = git(repo, ["rev-parse", "HEAD"]);
    const content = [`++ /dev/null`, `++ ${"/home/"}jdoe/first`, `path = ${"/home/"}jdoe/second`, ""].join("\n");
    writeRel(repo, "docs/plus.txt", content);
    git(repo, ["add", "docs/plus.txt"]);

    const staged = runScan(repo, ["--staged", "--json"]);
    expect(staged.status, staged.out).toBe(1);
    const stagedFindings = (JSON.parse(staged.stdout) as { findings: Array<{ rel: string; lineNo: number }> }).findings;
    expect(stagedFindings.map((f) => [f.rel, f.lineNo])).toEqual([
      ["docs/plus.txt", 2],
      ["docs/plus.txt", 3],
    ]);

    git(repo, ["commit", "-q", "-m", "add lines starting with plus"]);
    const ranged = runScan(repo, ["--range", `${base}..HEAD`, "--json"]);
    expect(ranged.status, ranged.out).toBe(1);
    const rangedFindings = (JSON.parse(ranged.stdout) as { findings: Array<{ rel: string; lineNo: number }> }).findings;
    expect(rangedFindings.map((f) => [f.rel, f.lineNo])).toEqual([
      ["docs/plus.txt", 2],
      ["docs/plus.txt", 3],
    ]);
  });

  it("scans range diffs with empty-tree attributes and textconv disabled", () => {
    const base = git(repo, ["rev-parse", "HEAD"]);
    git(repo, ["config", "diff.cleanconv.textconv", "printf 'clean\\n'"]);
    writeRel(repo, ".gitattributes", "docs/attr-nodiff.txt -diff\ndocs/attr-conv.txt diff=cleanconv\n");
    writeRel(repo, "docs/attr-nodiff.txt", `path = ${"/home/"}jdoe/a\n`);
    writeRel(repo, "docs/attr-conv.txt", `path = ${"/home/"}jdoe/b\n`);
    git(repo, ["add", ".gitattributes", "docs/attr-nodiff.txt", "docs/attr-conv.txt"]);
    git(repo, ["commit", "-q", "-m", "add files with diff attributes"]);

    const res = runScan(repo, ["--range", `${base}..HEAD`, "--json"]);
    expect(res.status, res.out).toBe(1);
    const findings = (JSON.parse(res.stdout) as { findings: Array<{ rel: string; lineNo: number }> }).findings;
    expect(findings.map((f) => [f.rel, f.lineNo]).toSorted()).toEqual([
      ["docs/attr-conv.txt", 1],
      ["docs/attr-nodiff.txt", 1],
    ]);
  });

  it("unquotes quoted paths and preserves non-ASCII paths in diff scans", () => {
    const base = git(repo, ["rev-parse", "HEAD"]);
    const utf8Path = "docs/café.txt";
    const quotedPath = 'docs/q"uote.txt';
    writeRel(repo, utf8Path, `path = ${"/home/"}jdoe/utf8\n`);
    writeRel(repo, quotedPath, `path = ${"/home/"}jdoe/quoted\n`);
    git(repo, ["add", utf8Path, quotedPath]);
    git(repo, ["commit", "-q", "-m", "add non-ascii and quoted paths"]);

    const res = runScan(repo, ["--range", `${base}..HEAD`, "--json"]);
    expect(res.status, res.out).toBe(1);
    const findings = (JSON.parse(res.stdout) as { findings: Array<{ rel: string; lineNo: number }> }).findings;
    expect(findings.map((f) => f.rel).toSorted()).toEqual([utf8Path, quotedPath]);
  });

  it("diffs NUL-byte files as text in staged and range scans", () => {
    const base = git(repo, ["rev-parse", "HEAD"]);
    fs.mkdirSync(path.join(repo, "docs"), { recursive: true });
    fs.writeFileSync(path.join(repo, "docs/icon.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    fs.writeFileSync(
      path.join(repo, "docs/client-usage-store.ts"),
      fs.readFileSync(path.join(ROOT, "runtime/src/gateway/client-usage-store.ts")),
    );
    git(repo, ["add", "docs/icon.png", "docs/client-usage-store.ts"]);
    expect(runScan(repo, ["--staged"]).status).toBe(0);
    git(repo, ["commit", "-q", "-m", "add png and tracked NUL-byte ts file"]);
    expect(runScan(repo, ["--range", `${base}..HEAD`]).status).toBe(0);

    // Ordinary edit to a tracked file containing a literal NUL byte passes.
    const beforeEdit = git(repo, ["rev-parse", "HEAD"]);
    fs.appendFileSync(path.join(repo, "docs/client-usage-store.ts"), "\n// ordinary edit\n");
    git(repo, ["add", "docs/client-usage-store.ts"]);
    expect(runScan(repo, ["--staged"]).status).toBe(0);
    git(repo, ["commit", "-q", "-m", "ordinary edit to NUL-byte ts file"]);
    expect(runScan(repo, ["--range", `${beforeEdit}..HEAD`]).status).toBe(0);

    // NUL-byte files holding matches (including .png and paths ending with " and /dev/null") are caught.
    const beforeMatches = git(repo, ["rev-parse", "HEAD"]);
    fs.writeFileSync(
      path.join(repo, "docs/blob.png"),
      Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]),
        Buffer.from(` ${"/home/"}jdoe/one\npath = ${"/home/"}jdoe/two\n`),
      ]),
    );
    const weirdPath = "docs/a and /dev/null";
    fs.mkdirSync(path.dirname(path.join(repo, weirdPath)), { recursive: true });
    fs.writeFileSync(path.join(repo, weirdPath), Buffer.from(`prefix\x00\npath = ${"/home/"}jdoe/three\n`));
    git(repo, ["add", "docs/blob.png", weirdPath]);

    const staged = runScan(repo, ["--staged", "--json"]);
    expect(staged.status, staged.out).toBe(1);
    expect(
      (JSON.parse(staged.stdout) as { findings: Array<{ rel: string; lineNo: number; ruleId: string }> }).findings.map(
        (f) => [f.rel, f.lineNo, f.ruleId],
      ),
    ).toEqual([
      [weirdPath, 2, "linux-home-path"],
      ["docs/blob.png", 1, "linux-home-path"],
      ["docs/blob.png", 2, "linux-home-path"],
    ]);

    git(repo, ["commit", "-q", "-m", "add NUL-byte files with matches"]);
    const ranged = runScan(repo, ["--range", `${beforeMatches}..HEAD`, "--json"]);
    expect(ranged.status, ranged.out).toBe(1);
    expect(
      (JSON.parse(ranged.stdout) as { findings: Array<{ rel: string; lineNo: number; ruleId: string }> }).findings.map(
        (f) => [f.rel, f.lineNo, f.ruleId],
      ),
    ).toEqual([
      [weirdPath, 2, "linux-home-path"],
      ["docs/blob.png", 1, "linux-home-path"],
      ["docs/blob.png", 2, "linux-home-path"],
    ]);
  });

  it("uses remerge diffs for two-parent merges and refuses commits with more than two parents", () => {
    const base = git(repo, ["rev-parse", "HEAD"]);
    git(repo, ["checkout", "-q", "-b", "feat"]);
    commitFile(repo, "feat.txt", "clean feature line\n", "feature commit");

    // Advance main after branch point with a file that would match if re-diffed against first parent.
    git(repo, ["checkout", "-q", "main"]);
    commitFile(repo, "main-only.txt", `path = ${"/home/"}jdoe/on-main\n`, "main advance");

    // Clean merge of main into feat must pass main..feat.
    git(repo, ["checkout", "-q", "feat"]);
    git(repo, ["merge", "-q", "--no-edit", "main"]);
    const cleanMerge = runScan(repo, ["--range", "main..feat"]);
    expect(cleanMerge.status, cleanMerge.out).toBe(0);

    // Conflict resolution introducing a match fails.
    const beforeConflict = git(repo, ["rev-parse", "HEAD"]);
    git(repo, ["checkout", "-q", "main"]);
    commitFile(repo, "shared.txt", "from main\n", "main shared");
    git(repo, ["checkout", "-q", "feat"]);
    commitFile(repo, "shared.txt", "from feat\n", "feat shared");
    spawnSync("git", ["merge", "--no-commit", "main"], { cwd: repo, encoding: "utf8", env: gitEnv() });
    writeRel(repo, "shared.txt", `resolved ${"/home/"}jdoe/in-conflict\n`);
    git(repo, ["add", "shared.txt"]);
    git(repo, ["commit", "-q", "-m", "resolve conflict"]);
    const conflictRes = runScan(repo, ["--range", `${beforeConflict}..HEAD`, "--json"]);
    expect(conflictRes.status, conflictRes.out).toBe(1);
    expect(
      (JSON.parse(conflictRes.stdout) as { findings: Array<{ rel: string; ruleId: string }> }).findings.some(
        (f) => f.rel === "shared.txt" && f.ruleId === "linux-home-path",
      ),
    ).toBe(true);

    // Commit with more than two parents fails.
    git(repo, ["checkout", "-q", "main"]);
    git(repo, ["reset", "-q", "--hard", base]);
    git(repo, ["branch", "-D", "feat"]);
    git(repo, ["checkout", "-q", "-b", "s1", base]);
    commitFile(repo, "s1.txt", "one\n", "s1");
    git(repo, ["checkout", "-q", "-b", "s2", base]);
    commitFile(repo, "s2.txt", "two\n", "s2");
    git(repo, ["checkout", "-q", "main"]);
    commitFile(repo, "m.txt", "main\n", "m");
    git(repo, ["merge", "-q", "--no-edit", "s1", "s2"]);
    expect(runScan(repo, ["--range", `${base}..HEAD`]).status).toBe(1);
  });

  it("excludes engram/** from stale-engram-path while still running other rules on engram/**", () => {
    const concrete = ["engram", "events", "2026", "01", "real-note.md"].join("/");
    const notePath = ["engram", "concepts", "note.md"].join("/");
    const otherPath = ["engram", "concepts", "other.md"].join("/");
    commitFile(repo, notePath, `See ${concrete}\n`, "engram internal link");
    const cleanEngram = runScan(repo, ["--all"]);
    expect(cleanEngram.status, cleanEngram.out).toBe(0);

    commitFile(repo, "docs/note.md", `See ${concrete}\n`, "public stale engram ref");
    const publicRef = runScan(repo, ["--all", "--json"]);
    expect(publicRef.status, publicRef.out).toBe(1);
    expect(
      (JSON.parse(publicRef.stdout) as { findings: Array<{ rel: string; ruleId: string }> }).findings.map((f) => [
        f.rel,
        f.ruleId,
      ]),
    ).toEqual([["docs/note.md", "stale-engram-path"]]);

    commitFile(repo, otherPath, `path = ${"/home/"}jdoe/work\n`, "other rule inside engram");
    const otherRule = runScan(repo, ["--all", "--json"]);
    expect(otherRule.status, otherRule.out).toBe(1);
    expect(
      (JSON.parse(otherRule.stdout) as { findings: Array<{ rel: string; ruleId: string }> }).findings,
    ).toContainEqual(expect.objectContaining({ rel: otherPath, ruleId: "linux-home-path" }));
  });

  it("loads a private rules file once when ~/.config/arc or --rules reaches it through a symlink", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "identity-symlink-rules-"));
    const realRulesDir = path.join(tmpRoot, "real-rules");
    const fakeHome = path.join(tmpRoot, "home");
    const privHost = ["zz-symlink-private", "internal"].join(".");
    fs.mkdirSync(realRulesDir, { recursive: true });
    fs.mkdirSync(path.join(fakeHome, ".config"), { recursive: true });

    const realRulesFile = path.join(realRulesDir, "identity-scan-rules.json");
    fs.writeFileSync(
      realRulesFile,
      JSON.stringify({
        version: 1,
        rules: [{ id: "priv-symlink-rule", literals: [privHost] }],
      }),
      "utf8",
    );
    fs.symlinkSync(realRulesDir, path.join(fakeHome, ".config", "arc"), "dir");
    const symlinkedFile = path.join(tmpRoot, "linked-rules.json");
    fs.symlinkSync(realRulesFile, symlinkedFile, "file");

    const runWithDefaultDiscovery = (args: string[]) => {
      const result = spawnSync(process.execPath, [SCRIPT, ...args], {
        cwd: repo,
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: fakeHome,
          USERPROFILE: fakeHome,
          IDENTITY_SCAN_RULES: "",
        },
      });
      return {
        status: result.status,
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? "",
        out: `${result.stdout ?? ""}${result.stderr ?? ""}`,
      };
    };

    try {
      // --rules points to the real path while ~/.config/arc symlinks to the same folder.
      const clean = runWithDefaultDiscovery(["--all", "--rules", realRulesFile, "--require-private-rules"]);
      expect(clean.status, clean.out).toBe(0);

      // Explicit file symlink + real path passed together also deduplicate cleanly.
      const explicitDup = runScan(repo, [
        "--all",
        "--rules",
        realRulesFile,
        "--rules",
        symlinkedFile,
        "--require-private-rules",
      ]);
      expect(explicitDup.status, explicitDup.out).toBe(0);

      // The deduplicated rule still fires on a staged match.
      writeRel(repo, "docs/hit.md", `host = ${privHost}\n`);
      git(repo, ["add", "docs/hit.md"]);
      const flagged = runWithDefaultDiscovery([
        "--staged",
        "--rules",
        realRulesFile,
        "--require-private-rules",
        "--json",
      ]);
      expect(flagged.status, flagged.out).toBe(1);
      const parsed = JSON.parse(flagged.stdout) as { findings: Array<{ ruleId: string }> };
      expect(parsed.findings.map((f) => f.ruleId)).toContain("priv-symlink-rule");
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("tracks hunk line counts in diff scans for lines beginning with ++", () => {
    const base = git(repo, ["rev-parse", "HEAD"]);
    const content = [`++ /dev/null`, `++ ${"/home/"}jdoe/first`, `path = ${"/home/"}jdoe/second`, ""].join("\n");
    writeRel(repo, "docs/plus.txt", content);
    git(repo, ["add", "docs/plus.txt"]);

    const staged = runScan(repo, ["--staged", "--json"]);
    expect(staged.status, staged.out).toBe(1);
    const stagedFindings = (JSON.parse(staged.stdout) as { findings: Array<{ rel: string; lineNo: number }> }).findings;
    expect(stagedFindings.map((f) => [f.rel, f.lineNo])).toEqual([
      ["docs/plus.txt", 2],
      ["docs/plus.txt", 3],
    ]);

    git(repo, ["commit", "-q", "-m", "add lines starting with plus"]);
    const ranged = runScan(repo, ["--range", `${base}..HEAD`, "--json"]);
    expect(ranged.status, ranged.out).toBe(1);
    const rangedFindings = (JSON.parse(ranged.stdout) as { findings: Array<{ rel: string; lineNo: number }> }).findings;
    expect(rangedFindings.map((f) => [f.rel, f.lineNo])).toEqual([
      ["docs/plus.txt", 2],
      ["docs/plus.txt", 3],
    ]);
  });

  it("scans range diffs with empty-tree attributes and textconv disabled", () => {
    const base = git(repo, ["rev-parse", "HEAD"]);
    git(repo, ["config", "diff.cleanconv.textconv", "printf 'clean\\n'"]);
    writeRel(repo, ".gitattributes", "docs/attr-nodiff.txt -diff\ndocs/attr-conv.txt diff=cleanconv\n");
    writeRel(repo, "docs/attr-nodiff.txt", `path = ${"/home/"}jdoe/a\n`);
    writeRel(repo, "docs/attr-conv.txt", `path = ${"/home/"}jdoe/b\n`);
    git(repo, ["add", ".gitattributes", "docs/attr-nodiff.txt", "docs/attr-conv.txt"]);
    git(repo, ["commit", "-q", "-m", "add files with diff attributes"]);

    const res = runScan(repo, ["--range", `${base}..HEAD`, "--json"]);
    expect(res.status, res.out).toBe(1);
    const findings = (JSON.parse(res.stdout) as { findings: Array<{ rel: string; lineNo: number }> }).findings;
    expect(findings.map((f) => [f.rel, f.lineNo]).toSorted()).toEqual([
      ["docs/attr-conv.txt", 1],
      ["docs/attr-nodiff.txt", 1],
    ]);
  });

  it("unquotes quoted paths and preserves non-ASCII paths in diff scans", () => {
    const base = git(repo, ["rev-parse", "HEAD"]);
    const utf8Path = "docs/café.txt";
    const quotedPath = 'docs/q"uote.txt';
    writeRel(repo, utf8Path, `path = ${"/home/"}jdoe/utf8\n`);
    writeRel(repo, quotedPath, `path = ${"/home/"}jdoe/quoted\n`);
    git(repo, ["add", utf8Path, quotedPath]);
    git(repo, ["commit", "-q", "-m", "add non-ascii and quoted paths"]);

    const res = runScan(repo, ["--range", `${base}..HEAD`, "--json"]);
    expect(res.status, res.out).toBe(1);
    const findings = (JSON.parse(res.stdout) as { findings: Array<{ rel: string; lineNo: number }> }).findings;
    expect(findings.map((f) => f.rel).toSorted()).toEqual([utf8Path, quotedPath]);
  });

  it("diffs NUL-byte files as text in staged and range scans", () => {
    const base = git(repo, ["rev-parse", "HEAD"]);
    fs.mkdirSync(path.join(repo, "docs"), { recursive: true });
    fs.writeFileSync(path.join(repo, "docs/icon.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    fs.writeFileSync(
      path.join(repo, "docs/client-usage-store.ts"),
      fs.readFileSync(path.join(ROOT, "runtime/src/gateway/client-usage-store.ts")),
    );
    git(repo, ["add", "docs/icon.png", "docs/client-usage-store.ts"]);
    expect(runScan(repo, ["--staged"]).status).toBe(0);
    git(repo, ["commit", "-q", "-m", "add png and tracked NUL-byte ts file"]);
    expect(runScan(repo, ["--range", `${base}..HEAD`]).status).toBe(0);

    // Ordinary edit to a tracked file containing a literal NUL byte passes.
    const beforeEdit = git(repo, ["rev-parse", "HEAD"]);
    fs.appendFileSync(path.join(repo, "docs/client-usage-store.ts"), "\n// ordinary edit\n");
    git(repo, ["add", "docs/client-usage-store.ts"]);
    expect(runScan(repo, ["--staged"]).status).toBe(0);
    git(repo, ["commit", "-q", "-m", "ordinary edit to NUL-byte ts file"]);
    expect(runScan(repo, ["--range", `${beforeEdit}..HEAD`]).status).toBe(0);

    // NUL-byte files holding matches (including .png and paths ending with " and /dev/null") are caught.
    const beforeMatches = git(repo, ["rev-parse", "HEAD"]);
    fs.writeFileSync(
      path.join(repo, "docs/blob.png"),
      Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]),
        Buffer.from(` ${"/home/"}jdoe/one\npath = ${"/home/"}jdoe/two\n`),
      ]),
    );
    const weirdPath = "docs/a and /dev/null";
    fs.mkdirSync(path.dirname(path.join(repo, weirdPath)), { recursive: true });
    fs.writeFileSync(path.join(repo, weirdPath), Buffer.from(`prefix\x00\npath = ${"/home/"}jdoe/three\n`));
    git(repo, ["add", "docs/blob.png", weirdPath]);

    const staged = runScan(repo, ["--staged", "--json"]);
    expect(staged.status, staged.out).toBe(1);
    expect(
      (JSON.parse(staged.stdout) as { findings: Array<{ rel: string; lineNo: number; ruleId: string }> }).findings.map(
        (f) => [f.rel, f.lineNo, f.ruleId],
      ),
    ).toEqual([
      [weirdPath, 2, "linux-home-path"],
      ["docs/blob.png", 1, "linux-home-path"],
      ["docs/blob.png", 2, "linux-home-path"],
    ]);

    git(repo, ["commit", "-q", "-m", "add NUL-byte files with matches"]);
    const ranged = runScan(repo, ["--range", `${beforeMatches}..HEAD`, "--json"]);
    expect(ranged.status, ranged.out).toBe(1);
    expect(
      (JSON.parse(ranged.stdout) as { findings: Array<{ rel: string; lineNo: number; ruleId: string }> }).findings.map(
        (f) => [f.rel, f.lineNo, f.ruleId],
      ),
    ).toEqual([
      [weirdPath, 2, "linux-home-path"],
      ["docs/blob.png", 1, "linux-home-path"],
      ["docs/blob.png", 2, "linux-home-path"],
    ]);
  });

  it("uses remerge diffs for two-parent merges and refuses commits with more than two parents", () => {
    const base = git(repo, ["rev-parse", "HEAD"]);
    git(repo, ["checkout", "-q", "-b", "feat"]);
    commitFile(repo, "feat.txt", "clean feature line\n", "feature commit");

    // Advance main after branch point with a file that would match if re-diffed against first parent.
    git(repo, ["checkout", "-q", "main"]);
    commitFile(repo, "main-only.txt", `path = ${"/home/"}jdoe/on-main\n`, "main advance");

    // Clean merge of main into feat must pass main..feat.
    git(repo, ["checkout", "-q", "feat"]);
    git(repo, ["merge", "-q", "--no-edit", "main"]);
    const cleanMerge = runScan(repo, ["--range", "main..feat"]);
    expect(cleanMerge.status, cleanMerge.out).toBe(0);

    // Conflict resolution introducing a match fails.
    const beforeConflict = git(repo, ["rev-parse", "HEAD"]);
    git(repo, ["checkout", "-q", "main"]);
    commitFile(repo, "shared.txt", "from main\n", "main shared");
    git(repo, ["checkout", "-q", "feat"]);
    commitFile(repo, "shared.txt", "from feat\n", "feat shared");
    spawnSync("git", ["merge", "--no-commit", "main"], { cwd: repo, encoding: "utf8", env: gitEnv() });
    writeRel(repo, "shared.txt", `resolved ${"/home/"}jdoe/in-conflict\n`);
    git(repo, ["add", "shared.txt"]);
    git(repo, ["commit", "-q", "-m", "resolve conflict"]);
    const conflictRes = runScan(repo, ["--range", `${beforeConflict}..HEAD`, "--json"]);
    expect(conflictRes.status, conflictRes.out).toBe(1);
    expect(
      (JSON.parse(conflictRes.stdout) as { findings: Array<{ rel: string; ruleId: string }> }).findings.some(
        (f) => f.rel === "shared.txt" && f.ruleId === "linux-home-path",
      ),
    ).toBe(true);

    // Commit with more than two parents fails.
    git(repo, ["checkout", "-q", "main"]);
    git(repo, ["reset", "-q", "--hard", base]);
    git(repo, ["branch", "-D", "feat"]);
    git(repo, ["checkout", "-q", "-b", "s1", base]);
    commitFile(repo, "s1.txt", "one\n", "s1");
    git(repo, ["checkout", "-q", "-b", "s2", base]);
    commitFile(repo, "s2.txt", "two\n", "s2");
    git(repo, ["checkout", "-q", "main"]);
    commitFile(repo, "m.txt", "main\n", "m");
    git(repo, ["merge", "-q", "--no-edit", "s1", "s2"]);
    expect(runScan(repo, ["--range", `${base}..HEAD`]).status).toBe(1);
  });

  it("excludes engram/** from stale-engram-path while still running other rules on engram/**", () => {
    const concrete = ["engram", "events", "2026", "01", "real-note.md"].join("/");
    const notePath = ["engram", "concepts", "note.md"].join("/");
    const otherPath = ["engram", "concepts", "other.md"].join("/");
    commitFile(repo, notePath, `See ${concrete}\n`, "engram internal link");
    const cleanEngram = runScan(repo, ["--all"]);
    expect(cleanEngram.status, cleanEngram.out).toBe(0);

    commitFile(repo, "docs/note.md", `See ${concrete}\n`, "public stale engram ref");
    const publicRef = runScan(repo, ["--all", "--json"]);
    expect(publicRef.status, publicRef.out).toBe(1);
    expect(
      (JSON.parse(publicRef.stdout) as { findings: Array<{ rel: string; ruleId: string }> }).findings.map((f) => [
        f.rel,
        f.ruleId,
      ]),
    ).toEqual([["docs/note.md", "stale-engram-path"]]);

    commitFile(repo, otherPath, `path = ${"/home/"}jdoe/work\n`, "other rule inside engram");
    const otherRule = runScan(repo, ["--all", "--json"]);
    expect(otherRule.status, otherRule.out).toBe(1);
    expect(
      (JSON.parse(otherRule.stdout) as { findings: Array<{ rel: string; ruleId: string }> }).findings,
    ).toContainEqual(expect.objectContaining({ rel: otherPath, ruleId: "linux-home-path" }));
  });
});
