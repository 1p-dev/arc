/**
 * A release tag must name a commit that is already on main.
 *
 * Pushing a `v*` (or `gateway-v*`, `ui-v*`, `voice-v*`, `search-v*`,
 * `web-sdk-v*`) tag builds and publishes images or an npm package. Until
 * 2026-11-19 nothing checked where the tag pointed, and v4.0.32, v4.0.33,
 * v4.0.34 and v4.0.37 were built from commits that are not on main (task
 * T-65fe0b1790f9). Each tag-triggered workflow now calls
 * `.github/workflows/release-on-main.yml` first, and every other job in it
 * waits on that call, so a tag off main fails before anything is built.
 *
 * Two halves are pinned: the WIRING (every workflow a tag push starts has the
 * gate, and no job can run without it), read as text because the text is the
 * fact; and the CHECK (`scripts/ci/release-on-main.sh`), run for real against
 * a scratch repository with a main and a commit beside it.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const repoRoot = [process.cwd(), dirname(fileURLToPath(import.meta.url))]
  .flatMap((location) => [location, resolve(location, ".."), resolve(location, "../..")])
  .find((location) => existsSync(resolve(location, ".github/workflows")));
if (!repoRoot) throw new Error("could not resolve the repository root");

const WORKFLOWS = resolve(repoRoot, ".github/workflows");
const GATE_JOB = "release_on_main";

/** The workflows a tag push starts: an `on: push: tags:` block. */
function tagTriggered(): string[] {
  return readdirSync(WORKFLOWS)
    .filter((name) => name.endsWith(".yml"))
    .filter((name) => /^on:\n(?:[ \t].*\n|\n)*?  push:\n(?:    .*\n)*?    tags:/m.test(readFileSync(join(WORKFLOWS, name), "utf8")));
}

/** Top-level jobs and the `needs` each one names. */
function jobs(text: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const body = text.slice(text.search(/^jobs:\n/m));
  let current: string | undefined;
  for (const line of body.split("\n").slice(1)) {
    const job = /^  ([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (job) {
      current = job[1];
      out.set(current, []);
      continue;
    }
    const needs = /^    needs:\s*\[?([^\]]*)\]?\s*$/.exec(line);
    if (current && needs) out.set(current, needs[1].split(",").map((n) => n.trim()).filter(Boolean));
  }
  return out;
}

function waitsOnGate(job: string, graph: Map<string, string[]>, seen = new Set<string>()): boolean {
  if (job === GATE_JOB) return true;
  if (seen.has(job)) return false;
  seen.add(job);
  return (graph.get(job) ?? []).some((need) => waitsOnGate(need, graph, seen));
}

describe("every tag-triggered build waits on the release-on-main gate", () => {
  const triggered = tagTriggered();

  it("finds the release workflows", () => {
    expect(triggered).toEqual(
      expect.arrayContaining(["gateway-build.yml", "ui-build.yml", "voice-bot-build.yml", "search-indexer-build.yml", "web-sdk-publish.yml"]),
    );
  });

  it.each(triggered)("%s calls the gate and no job runs before it", (name) => {
    const text = readFileSync(join(WORKFLOWS, name), "utf8");
    expect(text).toMatch(new RegExp(`^  ${GATE_JOB}:\\n    uses: \\./\\.github/workflows/release-on-main\\.yml$`, "m"));
    const graph = jobs(text);
    const ungated = [...graph.keys()].filter((job) => !waitsOnGate(job, graph));
    expect(ungated).toEqual([]);
  });
});

describe("scripts/ci/release-on-main.sh", () => {
  const script = resolve(repoRoot, "scripts/ci/release-on-main.sh");
  const dir = mkdtempSync(join(tmpdir(), "release-on-main-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
  const commit = (cwd: string, file: string) => {
    writeFileSync(join(cwd, file), file);
    git(cwd, "add", file);
    git(cwd, "commit", "-q", "-m", file);
    return git(cwd, "rev-parse", "HEAD");
  };

  const origin = join(dir, "origin");
  const work = join(dir, "work");
  git(dir, "init", "-q", "-b", "main", origin);
  const merged = commit(origin, "a");
  const tip = commit(origin, "b");
  git(origin, "checkout", "-q", "-b", "side", merged);
  const offMain = commit(origin, "c");
  git(origin, "checkout", "-q", "main");
  git(dir, "clone", "-q", origin, work);
  git(work, "fetch", "-q", "origin", "side");

  const run = (sha: string) => {
    try {
      return { code: 0, out: execFileSync("bash", [script, sha, "v9.9.9"], { cwd: work, env, encoding: "utf8", stdio: "pipe" }) };
    } catch (error) {
      const failed = error as { status: number; stderr: string };
      return { code: failed.status, out: failed.stderr };
    }
  };

  it("passes main's tip and an older main commit", () => {
    expect(run(tip).code).toBe(0);
    expect(run(merged).code).toBe(0);
  });

  it("refuses a commit beside main, naming the tag and the sha", () => {
    const result = run(offMain);
    expect(result.code).toBe(1);
    expect(result.out).toContain("::error::v9.9.9 points at");
    expect(result.out).toContain(offMain);
    expect(result.out).toContain("not on main");
  });

  it("refuses, rather than passes, a sha it cannot read", () => {
    expect(run("0123456789abcdef0123456789abcdef01234567").code).toBe(2);
  });
});
