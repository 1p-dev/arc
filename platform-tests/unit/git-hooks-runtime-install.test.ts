/**
 * Installing the runtime's dependencies leaves the secret-scan hook on
 * (A-1125-22, 25 Nov 2026).
 *
 * `pnpm install` in `runtime/` runs the package's `prepare` script, which used
 * to set `core.hooksPath` to a relative `git-hooks`. Git resolves that from the
 * top of the working tree, where no `git-hooks/` exists, so every install
 * silently turned the pre-commit hook off, and with it the secret scan, which
 * runs nowhere else. The script now runs the one installer,
 * `scripts/install-git-hooks.sh`.
 *
 * Driven against a throwaway repository holding the real installer, hook,
 * scanner and the real `prepare` script, run as pnpm runs it: `sh -c` from the
 * package directory. The token is assembled at run time so this file does not
 * itself carry one for the hook to find.
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "..", "..");
const TOKEN = `ghp_${"A1b2C3d4".repeat(5)}`;
const TRACKED = ["scripts/install-git-hooks.sh", "scripts/git-hooks/pre-commit", "scripts/secret-scan.mjs"];

let repo: string;

function git(...args: string[]): string {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8", env: gitEnv() }).trim();
}

function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Hook Test",
    GIT_AUTHOR_EMAIL: "hooks@example.com",
    GIT_COMMITTER_NAME: "Hook Test",
    GIT_COMMITTER_EMAIL: "hooks@example.com",
  };
}

/** The runtime package's `prepare` script, run as pnpm runs a lifecycle script. */
function runPrepare(): void {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "runtime", "package.json"), "utf8")) as {
    scripts: { prepare: string };
  };
  execFileSync("sh", ["-c", pkg.scripts.prepare], { cwd: path.join(repo, "runtime"), env: gitEnv() });
}

/** Stage a file carrying a token and try to commit it. */
function commitToken(): { status: number | null; out: string } {
  fs.writeFileSync(path.join(repo, "config.txt"), `github = ${TOKEN}\n`);
  git("add", "config.txt");
  const result = spawnSync("git", ["commit", "-q", "-m", "adds a token"], {
    cwd: repo,
    encoding: "utf8",
    env: gitEnv(),
  });
  return { status: result.status, out: `${result.stdout}${result.stderr}` };
}

beforeEach(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "git-hooks-runtime-install-"));
  for (const file of TRACKED) {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.copyFileSync(path.join(ROOT, file), path.join(repo, file));
  }
  fs.mkdirSync(path.join(repo, "runtime"));
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "base");
});

afterEach(() => {
  fs.rmSync(repo, { recursive: true, force: true });
});

describe("pnpm install in runtime/ leaves the secret-scan hook on (A-1125-22)", () => {
  it("points a fresh clone at the tracked hooks, so a commit carrying a token is blocked", () => {
    runPrepare();
    expect(git("config", "--get", "core.hooksPath")).toBe("scripts/git-hooks");
    const result = commitToken();
    expect(result.status).not.toBe(0);
    expect(git("log", "--oneline")).not.toContain("adds a token");
  });

  it("keeps the hooks a clone already installed", () => {
    execFileSync("sh", ["scripts/install-git-hooks.sh"], { cwd: repo, env: gitEnv() });
    runPrepare();
    expect(git("config", "--get", "core.hooksPath")).toBe("scripts/git-hooks");
    expect(commitToken().status).not.toBe(0);
  });

  it("does nothing outside a git checkout, as in an image build", () => {
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), "git-hooks-no-checkout-"));
    fs.mkdirSync(path.join(bare, "runtime"));
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "runtime", "package.json"), "utf8")) as {
      scripts: { prepare: string };
    };
    try {
      const result = spawnSync("sh", ["-c", pkg.scripts.prepare], {
        cwd: path.join(bare, "runtime"),
        env: { ...gitEnv(), GIT_CEILING_DIRECTORIES: bare },
      });
      expect(result.status).toBe(0);
    } finally {
      fs.rmSync(bare, { recursive: true, force: true });
    }
  });
});
