/**
 * Pins the GitHub-hosted public PR/main check (`.github/workflows/pr-check-public.yml`)
 * and its README Checks badge (Q7).
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse, parseDocument } from "yaml";

const repoRoot = [process.cwd(), dirname(fileURLToPath(import.meta.url))]
  .flatMap((location) => [location, resolve(location, ".."), resolve(location, "../.."), resolve(location, "../../..")])
  .find((location) => existsSync(resolve(location, ".github/workflows")));
if (!repoRoot) {
  throw new Error("could not resolve the repository root");
}

const PUBLIC_CI_PATH = resolve(repoRoot, ".github/workflows/pr-check-public.yml");
const GUARD_CHECKS_PATH = resolve(repoRoot, ".github/workflows/guard-checks.yml");
const IDENTITY_SCAN_PATH = resolve(repoRoot, ".github/workflows/identity-scan.yml");

type WorkflowStep = {
  id?: string;
  name?: string;
  uses?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
  run?: string;
  if?: string;
};

type WorkflowJob = {
  name?: string;
  needs?: string | string[];
  outputs?: Record<string, string>;
  strategy?: {
    "fail-fast"?: boolean;
    matrix?: Record<string, unknown>;
  };
  "runs-on"?: unknown;
  uses?: string;
  if?: string;
  permissions?: Record<string, string>;
  environment?: string | { name?: string };
  "timeout-minutes"?: number;
  steps?: WorkflowStep[];
};

type Workflow = {
  on?: unknown;
  permissions?: Record<string, string>;
  concurrency?: { group?: string; "cancel-in-progress"?: unknown };
  env?: Record<string, string>;
  jobs?: Record<string, WorkflowJob>;
};

const INJECTION_RE = /\$\{\{\s*(github\.event\.|inputs\.|github\.head_ref)/;

function triggerNames(workflow: Workflow): string[] {
  const on = workflow.on;
  if (typeof on === "string") {
    return [on];
  }
  if (Array.isArray(on)) {
    return on.map(String);
  }
  return on && typeof on === "object" ? Object.keys(on) : [];
}

describe("public GitHub-hosted CI workflow (pr-check-public.yml)", () => {
  const text = readFileSync(PUBLIC_CI_PATH, "utf8");
  const operativeText = text
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");
  const workflow = parse(text) as Workflow;
  const serializedWorkflow = JSON.stringify(workflow);
  const jobs = Object.entries(workflow.jobs ?? {});

  it("parses cleanly as YAML with pull_request, push to main, and workflow_dispatch only", () => {
    const doc = parseDocument(text);
    expect(doc.errors).toEqual([]);
    expect(triggerNames(workflow).toSorted()).toEqual(["pull_request", "push", "workflow_dispatch"]);
    const on = workflow.on as {
      pull_request?: { branches?: string[]; types?: string[]; "paths-ignore"?: string[] };
      push?: { branches?: string[]; "paths-ignore"?: string[] };
    };
    expect(on.pull_request?.branches).toEqual(["main"]);
    expect(on.pull_request?.types).toEqual(["opened", "synchronize", "reopened", "ready_for_review"]);
    expect(on.pull_request?.["paths-ignore"]).toBeUndefined();
    expect((on.pull_request as { paths?: unknown } | undefined)?.paths).toBeUndefined();
    expect((on.push as { paths?: unknown } | undefined)?.paths).toBeUndefined();
    expect(on.push?.branches).toEqual(["main"]);
    expect(on.push?.["paths-ignore"]).toBeUndefined();
  });

  it("runs every job exclusively on GitHub-hosted ubuntu-24.04, never self-hosted", () => {
    expect(jobs.length).toBeGreaterThan(0);
    for (const [id, job] of jobs) {
      expect(job["runs-on"], id).toBe("ubuntu-24.04");
      expect(job["timeout-minutes"], id).toBeGreaterThan(0);
    }
    expect(workflow.jobs?.["runtime-tests"]?.["timeout-minutes"]).toBeGreaterThanOrEqual(90);
    expect(workflow.jobs?.["platform-tests"]?.["timeout-minutes"]).toBeGreaterThanOrEqual(90);
    expect(operativeText).not.toMatch(/self-hosted|runner-host/);
    expect(serializedWorkflow).not.toMatch(/self-hosted|runner-host/);
  });

  it("guards automatic triggers to public repos while allowing workflow_dispatch and fork PRs", () => {
    const entryJobs = jobs.filter(([, job]) => !job.needs || (Array.isArray(job.needs) && job.needs.length === 0));
    expect(entryJobs.map(([id]) => id)).toEqual(["gate"]);
    for (const [id, job] of entryJobs) {
      expect(job.if, id).toBe(
        "(!github.event.repository.private || github.event_name == 'workflow_dispatch') && (github.event_name != 'pull_request' || !github.event.pull_request.draft)",
      );
    }
    // Every worker job sits behind the gate (directly or via plan), and check-landing
    // runs on public repositories and workflow_dispatch while staying skipped on private repos.
    expect(workflow.jobs?.plan?.needs).toEqual(["gate"]);
    expect(workflow.jobs?.["check-landing"]?.if).toBe(
      "${{ always() && (!github.event.repository.private || github.event_name == 'workflow_dispatch') }}",
    );
    // Public fork PRs must be allowed on GitHub-hosted runners (gated by GitHub's outside contributor approval setting).
    expect(operativeText).not.toContain("head.repo.full_name == github.repository");
    expect(text).not.toMatch(/first-time/i);
  });

  it("mirrors PR #1294 hardening: contents:read, persist-credentials:false, zero secrets, no script injection", () => {
    expect(workflow.permissions).toEqual({ contents: "read" });
    expect(operativeText).not.toMatch(/secrets\.|GITHUB_TOKEN|id-token|:\s*write\b/);
    expect(serializedWorkflow).not.toMatch(/secrets\.|GITHUB_TOKEN|id-token|"write"/);

    const noCheckoutJobs = new Set(["gate", "check-landing"]);
    for (const [id, job] of jobs) {
      const checkouts = (job.steps ?? []).filter((step) => step.uses?.startsWith("actions/checkout@"));
      if (noCheckoutJobs.has(id)) {
        expect(checkouts.length, `${id} checkout`).toBe(0);
      } else {
        expect(checkouts.length, `${id} checkout`).toBeGreaterThan(0);
        for (const checkout of checkouts) {
          expect(checkout.with?.["persist-credentials"], id).toBe(false);
          expect(checkout.with?.["fetch-depth"], id).toBe(0);
        }
      }
      for (const step of job.steps ?? []) {
        if (step.run) {
          expect(step.run, `${id}:${step.name ?? "(unnamed)"}`).not.toMatch(INJECTION_RE);
        }
      }
    }
  });

  it("cancels superseded PR runs without cancelling main push runs for the badge", () => {
    expect(workflow.concurrency?.group).toBe("pr-check-public-${{ github.event.pull_request.number || github.ref }}");
    expect(workflow.concurrency?.["cancel-in-progress"]).toBe("${{ github.event_name == 'pull_request' }}");
  });

  it("handles browser-lane PRs by installing Playwright Chromium on browser shards instead of failing", () => {
    expect(text).toContain("runner image: ");
    expect(text).toContain("playwright-core install --with-deps chromium chromium-headless-shell");
    for (const shardJob of ["runtime-tests", "platform-tests"]) {
      const steps = workflow.jobs?.[shardJob]?.steps ?? [];
      const browserInstall = steps.find((step) =>
        step.run?.includes("playwright-core install --with-deps chromium chromium-headless-shell"),
      );
      expect(browserInstall?.if, shardJob).toBe("matrix.shard.browser == 1");
    }
    expect(text).toContain('bash scripts/check-landing.sh --since "$BASE" --only=core');
    expect(text).toContain(
      'bash scripts/check-landing.sh --since "$BASE" --only=runtime-whole --shard="${SHARD}/${SHARD_TOTAL}"',
    );
    expect(text).toContain(
      'bash scripts/check-landing.sh --since "$BASE" --only=platform-whole --shard="${SHARD}/${SHARD_TOTAL}"',
    );
  });

  it("fans out release-size plans across sharded jobs while keeping check-landing as the single required gate", () => {
    const workerJobs = ["core", "runtime-tests", "platform-tests", "ui", "web-sdk", "search-indexer"];
    const gateJob = workflow.jobs?.["check-landing"];
    expect(gateJob).toBeDefined();
    expect(gateJob?.needs).toEqual(["gate", "plan", ...workerJobs]);

    for (const shardJob of ["runtime-tests", "platform-tests"]) {
      const job = workflow.jobs?.[shardJob];
      expect(job?.strategy?.["fail-fast"], shardJob).toBe(false);
      const shardExpr = job?.strategy?.matrix?.shard;
      expect(typeof shardExpr === "string" ? shardExpr : "", shardJob).toContain("fromJSON(");
    }

    // Runtime shards bound Vitest batching, worker concurrency, and Node heap;
    // platform shards keep CHECK_LANDING_WHOLE_TREE_LIMIT unset so check-landing.test.ts
    // observes the default 30m limit.
    const runtimeStep = (workflow.jobs?.["runtime-tests"]?.steps ?? []).find((step) =>
      step.run?.includes("--only=runtime-whole"),
    );
    expect(runtimeStep?.env?.CHECK_LANDING_VITEST_BATCH_SIZE).toBe("50");
    expect(runtimeStep?.env?.CHECK_LANDING_VITEST_MAX_WORKERS).toBe("2");
    expect(runtimeStep?.env?.CHECK_LANDING_NODE_MAX_OLD_SPACE_MB).toBe("4096");
    expect(runtimeStep?.env?.CHECK_LANDING_WHOLE_TREE_LIMIT).toBe("60m");

    const platformStep = (workflow.jobs?.["platform-tests"]?.steps ?? []).find((step) =>
      step.run?.includes("--only=platform-whole"),
    );
    expect(platformStep?.env?.CHECK_LANDING_VITEST_BATCH_SIZE).toBe("50");
    expect(platformStep?.env?.CHECK_LANDING_WHOLE_TREE_LIMIT).toBeUndefined();

    // check-landing fails whenever gate or plan did not succeed, or any job was cancelled.
    const aggregateStep = (gateJob?.steps ?? []).find((step) => step.name === "Verify all planned checks passed");
    expect(aggregateStep?.env?.GATE_RESULT).toBe("${{ needs.gate.result }}");
    expect(aggregateStep?.env?.PLAN_RESULT).toBe("${{ needs.plan.result }}");
    expect(aggregateStep?.run).toContain('if [ "$GATE_RESULT" != "success" ]; then');
    expect(aggregateStep?.run).toContain('if [ "$PLAN_RESULT" != "success" ]; then');
    const baseResults = {
      GATE_RESULT: "success",
      PLAN_RESULT: "success",
      CORE_RESULT: "success",
      RUNTIME_TESTS_RESULT: "skipped",
      PLATFORM_TESTS_RESULT: "skipped",
      UI_RESULT: "skipped",
      WEB_SDK_RESULT: "skipped",
      SEARCH_INDEXER_RESULT: "skipped",
    };
    const runAggregate = (overrides: Partial<typeof baseResults>) => {
      try {
        execFileSync("bash", ["-c", aggregateStep?.run ?? ""], {
          env: { ...process.env, ...baseResults, ...overrides },
          stdio: "pipe",
        });
        return true;
      } catch {
        return false;
      }
    };
    expect(runAggregate({})).toBe(true);
    for (const key of Object.keys(baseResults) as Array<keyof typeof baseResults>) {
      expect(runAggregate({ [key]: "cancelled" }), `${key}=cancelled`).toBe(false);
    }

    // Run the workflow's own plan parser against a release-size plan to pin shard
    // counts, total test preservation, and per-shard browser routing.
    const planStep = (workflow.jobs?.plan?.steps ?? []).find((step) => step.name === "Plan checks");
    const planRun = planStep?.run ?? "";
    const pyStart = planRun.indexOf("<<'PY'\n");
    const pyEnd = planRun.lastIndexOf("\nPY");
    expect(pyStart).toBeGreaterThan(-1);
    expect(pyEnd).toBeGreaterThan(pyStart);
    const parserCode = planRun.slice(pyStart + "<<'PY'\n".length, pyEnd);

    const dir = mkdtempSync(join(tmpdir(), "public-ci-plan-"));
    try {
      const parserPath = join(dir, "parse.py");
      writeFileSync(parserPath, parserCode, "utf8");

      const parsePlan = (planText: string, ui = "0", webSdk = "0", searchIdx = "0") => {
        const planFile = join(dir, "plan.txt");
        const outFile = join(dir, "out.txt");
        writeFileSync(planFile, planText, "utf8");
        writeFileSync(outFile, "", "utf8");
        execFileSync("python3", [parserPath, planFile, outFile, ui, webSdk, searchIdx], { encoding: "utf8" });
        return Object.fromEntries(
          readFileSync(outFile, "utf8")
            .trim()
            .split("\n")
            .map((line) => {
              const eq = line.indexOf("=");
              return [line.slice(0, eq), line.slice(eq + 1)];
            }),
        );
      };

      const docsOnly = parsePlan(
        "check-landing: 0 changed file(s)\ncheck-landing: nothing here reaches the runtime or the platform tests. Nothing to check.\n",
      );
      expect(docsOnly.run_core).toBe("0");
      expect(docsOnly.run_runtime).toBe("0");
      expect(docsOnly.run_platform).toBe("0");
      expect(JSON.parse(docsOnly.runtime_matrix)).toEqual([{ shard: 1, total: 1, count: 0, browser: 0 }]);

      const runtimeTests = Array.from({ length: 4965 }, (_, i) =>
        i < 6 ? `src/browser/case-${i}.chromium.test.ts` : `src/unit/case-${i}.test.ts`,
      );
      const platformTests = Array.from({ length: 581 }, (_, i) => `unit/case-${i}.test.ts`);
      const bigPlan = [
        "check-landing: 4318 changed file(s)",
        "boundaries: pnpm --dir runtime check:boundaries",
        "plugin-sdk-dts: pnpm --dir runtime build:plugin-sdk:dts (TypeScript 5.9)",
        "lint (1):",
        "  src/index.ts",
        `runtime whole-tree tests (${runtimeTests.length}):`,
        ...runtimeTests.map((f) => `  ${f}`),
        `platform whole-tree tests (${platformTests.length}):`,
        ...platformTests.map((f) => `  ${f}`),
        "CI tests:",
        "  unit/ci-battery-workflow.test.ts",
        "step limits: 15m, the whole-tree steps 30m",
        "runner image: browser",
        "",
      ].join("\n");
      const big = parsePlan(bigPlan, "1", "1", "1");
      expect(big.run_core).toBe("1");
      expect(big.needs_runtime_build).toBe("1");
      expect(big.run_ci_tests).toBe("1");
      expect(big.run_runtime).toBe("1");
      expect(big.run_platform).toBe("1");
      expect(big.check_ui).toBe("1");
      expect(big.check_web_sdk).toBe("1");
      expect(big.check_search_indexer).toBe("1");

      const rtMatrix = JSON.parse(big.runtime_matrix) as Array<{
        shard: number;
        total: number;
        count: number;
        browser: number;
      }>;
      expect(rtMatrix).toHaveLength(16);
      expect(rtMatrix.reduce((sum, e) => sum + e.count, 0)).toBe(4965);
      expect(rtMatrix.filter((e) => e.browser === 1)).toHaveLength(6);
      expect(rtMatrix.filter((e) => e.browser === 0)).toHaveLength(10);

      const ptMatrix = JSON.parse(big.platform_matrix) as Array<{
        shard: number;
        total: number;
        count: number;
        browser: number;
      }>;
      expect(ptMatrix).toHaveLength(4);
      expect(ptMatrix.reduce((sum, e) => sum + e.count, 0)).toBe(581);
      expect(ptMatrix.every((e) => e.browser === 0)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves secret and identity scanning to guard-checks.yml and deletes identity-scan.yml", () => {
    const planSteps = workflow.jobs?.plan?.steps ?? [];
    expect(planSteps.some((step) => step.name === "Scan added lines for secrets")).toBe(false);
    expect(planSteps.some((step) => step.run?.includes("secret-scan.mjs"))).toBe(false);
    expect(planSteps.some((step) => step.run && /\b(pnpm|npm)\b.*\b(install|ci)\b/.test(step.run))).toBe(false);
    expect(existsSync(IDENTITY_SCAN_PATH)).toBe(false);
  });

  it("avoids pipefail grep -q SIGPIPE traps on git diff checks", () => {
    expect(text).not.toMatch(/git diff[^\n]*\|\s*grep\s+-q/);
  });

  it("wires the README Checks badge to pr-check-public.yml on main (Q7)", () => {
    const readme = readFileSync(resolve(repoRoot, "README.md"), "utf8");
    expect(readme).toContain(
      "[![Checks](https://github.com/1p-dev/arc/actions/workflows/pr-check-public.yml/badge.svg?branch=main)](https://github.com/1p-dev/arc/actions/workflows/pr-check-public.yml)",
    );
  });
});

describe("pull request guard checks workflow (guard-checks.yml)", () => {
  const text = readFileSync(GUARD_CHECKS_PATH, "utf8");
  const operativeText = text
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");
  const workflow = parse(text) as Workflow;
  const serializedWorkflow = JSON.stringify(workflow);
  const jobs = Object.entries(workflow.jobs ?? {});
  const expectedOutsiderExpr =
    "vars.TRUSTED_FORK_REPO == '' || github.event.pull_request.head.repo.full_name != vars.TRUSTED_FORK_REPO";
  const expectedEnv = `\${{ (${expectedOutsiderExpr}) && 'outsider-approval' || '' }}`;

  it("parses cleanly and triggers only on pull_request_target to main", () => {
    const doc = parseDocument(text);
    expect(doc.errors).toEqual([]);
    expect(triggerNames(workflow)).toEqual(["pull_request_target"]);
    const on = workflow.on as {
      pull_request_target?: { branches?: string[]; types?: string[]; "paths-ignore"?: string[]; paths?: string[] };
    };
    expect(on.pull_request_target?.branches).toEqual(["main"]);
    expect(on.pull_request_target?.types).toEqual(["opened", "synchronize", "reopened", "ready_for_review"]);
    expect(on.pull_request_target?.["paths-ignore"]).toBeUndefined();
    expect(on.pull_request_target?.paths).toBeUndefined();
  });

  it("runs three ordinary jobs with no needs, no if, outsider-approval environment, read-only permissions, and no secrets or cache", () => {
    expect(workflow.permissions).toEqual({ contents: "read" });
    expect(operativeText).not.toMatch(/secrets\.|GITHUB_TOKEN|id-token|:\s*write\b|actions\/cache|\bcache\s*:/);
    expect(serializedWorkflow).not.toMatch(/secrets\.|GITHUB_TOKEN|id-token|"write"|actions\/cache/);
    expect(jobs.map(([id]) => id).toSorted()).toEqual(["identity-scan", "old-history", "secret-scan"]);

    for (const [id, job] of jobs) {
      expect(job.uses, id).toBeUndefined();
      expect(job.needs, id).toBeUndefined();
      expect(job.if, id).toBeUndefined();
      expect(job["runs-on"], id).toBe("ubuntu-24.04");
      expect(job["timeout-minutes"], id).toBeGreaterThan(0);
      expect(job.environment, id).toBe(expectedEnv);

      const checkouts = (job.steps ?? []).filter((step) => step.uses?.startsWith("actions/checkout@"));
      expect(checkouts.length, `${id} checkout`).toBe(1);
      expect(checkouts[0]?.with?.ref, `${id} base-only checkout`).toBeUndefined();
      expect(checkouts[0]?.with?.["fetch-depth"], id).toBe(0);
      expect(checkouts[0]?.with?.["persist-credentials"], id).toBe(false);

      for (const step of job.steps ?? []) {
        if (step.run) {
          expect(step.run, `${id}:${step.name ?? "(unnamed)"}`).not.toContain("${{");
          expect(step.run, id).not.toMatch(/\bgit\s+(checkout|switch|merge|cherry-pick)\b/);
          expect(step.run, id).not.toMatch(/\b(pnpm|npm)\b.*\b(install|ci|build)\b/);
          expect(step.run, id).not.toContain("|| true");
        }
      }
    }
  });

  it("runs base secret-scan with --hide-values (and --no-inline-pragmas for outsiders) and base identity-scan over BASE..PR_HEAD", () => {
    const secretStep = workflow.jobs?.["secret-scan"]?.steps?.find((step) => step.run);
    expect(secretStep?.env?.OUTSIDER).toBe(`\${{ ${expectedOutsiderExpr} }}`);
    const secretRun = secretStep?.run ?? "";
    expect(secretRun).toContain('[ "$OUTSIDER" = true ]');
    expect(secretRun).toContain("--no-inline-pragmas");
    expect(secretRun).toContain(
      'node scripts/secret-scan.mjs --config .secret-scan.json --range "${BASE}..${PR_HEAD}" --hide-values',
    );
    expect(secretRun).toContain('origin "refs/pull/${PR_NUMBER}/head"');

    const identityRun = workflow.jobs?.["identity-scan"]?.steps?.find((step) => step.run)?.run ?? "";
    expect(identityRun).toContain(
      'node scripts/identity-scan.mjs --config .identity-scan.json --range "${BASE}..${PR_HEAD}"',
    );
    expect(identityRun).not.toContain("--public-only");
    expect(identityRun).toContain('origin "refs/pull/${PR_NUMBER}/head"');
  });

  it("fails old-history on any unrelated root commit without printing commit hashes, and passes normal history", () => {
    const script =
      workflow.jobs?.["old-history"]?.steps?.find((step) => step.name === "Check pull request root history")?.run ?? "";
    expect(script).toContain("git rev-list --max-parents=0");

    const dir = mkdtempSync(join(tmpdir(), "guard-old-history-"));
    try {
      const origin = join(dir, "origin.git");
      const author = join(dir, "author");
      const runner = join(dir, "runner");
      const runnerTemp = join(dir, "runner-temp");
      const gitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      };
      const git = (args: string[]) =>
        execFileSync("git", args, { env: gitEnv, encoding: "utf8", stdio: "pipe" }).trim();
      git(["init", "--bare", "-b", "main", origin]);
      git(["clone", origin, author]);
      writeFileSync(join(author, "base.txt"), "base\n", "utf8");
      git(["-C", author, "add", "base.txt"]);
      git(["-C", author, "commit", "-m", "base"]);
      git(["-C", author, "push", "origin", "main"]);
      const baseRoot = git(["-C", author, "rev-parse", "HEAD"]);

      // PR 1: normal branch from main
      git(["-C", author, "checkout", "-b", "good"]);
      writeFileSync(join(author, "good.txt"), "ok\n", "utf8");
      git(["-C", author, "add", "good.txt"]);
      git(["-C", author, "commit", "-m", "good"]);
      const goodHead = git(["-C", author, "rev-parse", "HEAD"]);
      git(["-C", author, "push", "origin", "HEAD:refs/pull/1/head"]);

      // PR 2: orphan commit
      git(["-C", author, "checkout", "--orphan", "orphan"]);
      git(["-C", author, "rm", "-rf", "."]);
      writeFileSync(join(author, "orphan.txt"), "unrelated\n", "utf8");
      git(["-C", author, "add", "orphan.txt"]);
      git(["-C", author, "commit", "-m", "orphan"]);
      const orphanRoot = git(["-C", author, "rev-parse", "HEAD"]);
      git(["-C", author, "push", "origin", "HEAD:refs/pull/2/head"]);

      // PR 3: main branch merging the orphan history
      git(["-C", author, "checkout", "-b", "merged", "main"]);
      git(["-C", author, "merge", "--allow-unrelated-histories", "-m", "merge", "orphan"]);
      const mergedHead = git(["-C", author, "rev-parse", "HEAD"]);
      git(["-C", author, "push", "origin", "HEAD:refs/pull/3/head"]);

      git(["clone", origin, runner]);
      execFileSync("mkdir", ["-p", runnerTemp]);

      const runCheck = (prNumber: string, prHead: string) => {
        try {
          const out = execFileSync("bash", ["-c", script], {
            cwd: runner,
            env: { ...gitEnv, RUNNER_TEMP: runnerTemp, PR_NUMBER: prNumber, PR_HEAD: prHead },
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
          });
          return { ok: true, output: out };
        } catch (err) {
          const e = err as { stdout?: string; stderr?: string };
          return { ok: false, output: `${e.stdout ?? ""}\n${e.stderr ?? ""}` };
        }
      };

      const good = runCheck("1", goodHead);
      expect(good.ok, good.output).toBe(true);
      expect(good.output).not.toMatch(/[0-9a-f]{7,40}/);

      const orphan = runCheck("2", orphanRoot);
      expect(orphan.ok).toBe(false);
      expect(orphan.output).not.toContain(orphanRoot.slice(0, 7));
      expect(orphan.output).not.toContain(baseRoot.slice(0, 7));
      expect(orphan.output).not.toMatch(/[0-9a-f]{7,40}/);

      const merged = runCheck("3", mergedHead);
      expect(merged.ok).toBe(false);
      expect(merged.output).not.toContain(orphanRoot.slice(0, 7));
      expect(merged.output).not.toContain(mergedHead.slice(0, 7));
      expect(merged.output).not.toMatch(/[0-9a-f]{7,40}/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("checks restricted paths as the first step of old-history with pull-requests:read only on that job", () => {
    expect(workflow.jobs?.["secret-scan"]?.permissions).toBeUndefined();
    expect(workflow.jobs?.["identity-scan"]?.permissions).toBeUndefined();
    expect(workflow.jobs?.["old-history"]?.permissions).toEqual({
      contents: "read",
      "pull-requests": "read",
    });

    const firstStep = workflow.jobs?.["old-history"]?.steps?.[0];
    expect(firstStep?.name).toBe("Check restricted paths");
    expect(firstStep?.env).toEqual({
      GH_TOKEN: "${{ github.token }}",
      OUTSIDER: `\${{ ${expectedOutsiderExpr} }}`,
      PR: "${{ github.event.pull_request.number }}",
      COUNT: "${{ github.event.pull_request.changed_files }}",
      HEAD_SHA: "${{ github.event.pull_request.head.sha }}",
    });

    // Verify both environment and OUTSIDER expressions fail closed when TRUSTED_FORK_REPO is unset or empty.
    const evalOutsider = (expr: string, trustedFork: string | undefined, headRepo: string | null) => {
      const normalized = expr.replace(/^\$\{\{\s*/, "").replace(/\s*\}\}$/, "");
      const varsVal = trustedFork ?? "";
      const headVal = headRepo ?? "";
      if (normalized === expectedOutsiderExpr) {
        return varsVal === "" || headVal !== varsVal;
      }
      if (normalized === `(${expectedOutsiderExpr}) && 'outsider-approval' || ''`) {
        return varsVal === "" || headVal !== varsVal ? "outsider-approval" : "";
      }
      throw new Error(`unexpected expression: ${expr}`);
    };
    const cases: Array<[string | undefined, string | null, boolean]> = [
      [undefined, "owner/arc", true],
      ["", "owner/arc", true],
      [undefined, null, true],
      ["", "", true],
      ["owner/arc", null, true],
      ["owner/arc", "outsider/arc", true],
      ["owner/arc", "owner/arc", false],
    ];
    for (const [trustedFork, headRepo, expectOutsider] of cases) {
      expect(evalOutsider(firstStep!.env!.OUTSIDER, trustedFork, headRepo)).toBe(expectOutsider);
      for (const [id, job] of jobs) {
        const environment = typeof job.environment === "string" ? job.environment : "";
        expect(evalOutsider(environment, trustedFork, headRepo), id).toBe(expectOutsider ? "outsider-approval" : "");
      }
    }
    const run = firstStep?.run ?? "";
    expect(run).toContain('[ "$OUTSIDER" = true ] || exit 0');
    expect(run).toContain('gh api --paginate "repos/$GITHUB_REPOSITORY/pulls/$PR/files?per_page=100"');
    expect(run).toContain('[ "$(wc -l < "$RUNNER_TEMP/files")" -eq "$COUNT" ] || exit 1');
    expect(run).toContain("tr '\\t' '\\n'");

    const start = run.indexOf("<<'PATTERNS'\n");
    const end = run.indexOf("\nPATTERNS", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const patterns = run.slice(start + "<<'PATTERNS'\n".length, end);

    const dir = mkdtempSync(join(tmpdir(), "guard-restricted-paths-"));
    try {
      const patternFile = join(dir, "patterns.txt");
      const pathFile = join(dir, "path.txt");
      writeFileSync(patternFile, `${patterns}\n`, "utf8");

      const matches = (candidate: string): boolean => {
        writeFileSync(pathFile, `${candidate}\n`, "utf8");
        try {
          execFileSync("grep", ["-Eqf", patternFile, pathFile], { stdio: "ignore" });
          return true;
        } catch (err) {
          const code = (err as { status?: number }).status;
          if (code === 1) {
            return false;
          }
          throw err;
        }
      };

      const configExts = ["js", "mjs", "cjs", "ts", "mts", "cts", "json"];
      const configStems = [
        "vite",
        "vite.dev",
        "playwright",
        "tsdown",
        "tsup",
        "eslint",
        "postcss",
        "tailwind",
        "tailwind.apps-ui",
        "oxlint",
        "oxfmt",
      ];
      const shouldMatch = [
        // 1-2: .github/**, scripts/**
        ".github/CODEOWNERS",
        ".github/workflows/guard-checks.yml",
        "scripts/check-landing.sh",
        "scripts/ci/battery-plan.sh",
        // 3-4: root config files
        ".identity-scan.json",
        ".secret-scan.json",
        // package/lock/workspace manifests & dotfiles at any depth
        ".nvmrc",
        "runtime/.nvmrc",
        "a/b/.nvmrc",
        "package.json",
        "runtime/package.json",
        "a/b/package.json",
        "package-lock.json",
        "ui/package-lock.json",
        "npm-shrinkwrap.json",
        "runtime/npm-shrinkwrap.json",
        "pnpm-lock.yaml",
        "runtime/pnpm-lock.yaml",
        "pnpm-workspace.yaml",
        "runtime/pnpm-workspace.yaml",
        "pnpm-workspace.yml",
        "runtime/pnpm-workspace.yml",
        ".npmrc",
        "runtime/.npmrc",
        ".pnpmfile.cjs",
        "runtime/.pnpmfile.cjs",
        ".oxlintrc.json",
        "runtime/.oxlintrc.json",
        ".oxlintrc.jsonc",
        "runtime/.oxlintrc.jsonc",
        ".oxfmtrc.json",
        "runtime/.oxfmtrc.json",
        ".oxfmtrc.jsonc",
        "runtime/.oxfmtrc.jsonc",
        ".prettierignore",
        "runtime/.prettierignore",
        ".gitattributes",
        "runtime/.gitattributes",
        ".gitmodules",
        "sub/.gitmodules",
        ".node-version",
        "runtime/.node-version",
        ".env",
        "runtime/.env",
        ".env.local",
        ".env.test",
        "platform-tests/.env.test",
        "platform-tests/.env.test.example",
        "deploy/.env.example",
        "runtime/.env.production.local",
        // tsconfig, vitest, and tool config files across js/mjs/cjs/ts/mts/cts/json
        "tsconfig.json",
        "runtime/tsconfig.base.json",
        "vitest.config.ts",
        "runtime/vitest.e2e.config.ts",
        ...configStems.flatMap((stem) =>
          configExts.flatMap((ext) => [`${stem}.config.${ext}`, `ui/${stem}.config.${ext}`]),
        ),
        // subtree script/patch/helper folders
        "runtime/patches/dep.patch",
        "runtime/patches/sub/dep.patch",
        "runtime/scripts/build.mjs",
        "packages/web-sdk/scripts/gen.mjs",
        "services/search-indexer/scripts/check.sh",
        "platform-tests/scripts/run.mjs",
        "platform-tests/helpers/vitest-bundled-plugins.ts",
        "ui/scripts/check.mjs",
        // test harness files & CI workflow tests
        "runtime/test/setup.ts",
        "runtime/test/global-setup.ts",
        "runtime/test/non-isolated-runner.ts",
        "runtime/test/test-env.ts",
        "runtime/test/git-hooks-pre-commit.test.ts",
        "runtime/test/helpers/env.ts",
        "runtime/test/helpers/sub/mock.ts",
        "platform-tests/setup.ts",
        "platform-tests/unit/ci-battery-workflow.test.ts",
        "ui/src/test/setup.ts",
        "ui/src/test/helpers/render.tsx",
        "runtime/src/scripts/ci-workflow-runners.test.ts",
        "runtime/src/scripts/ci-new.test.ts",
      ];

      const shouldNotMatch = [
        // Near misses for .github/** and scripts/**
        "docs/.github/note.md",
        ".github-docs/readme.md",
        ".github",
        "docs/scripts/example.sh",
        "scripts-extra/a.sh",
        "scripts",
        // Near misses for root dotfiles
        "sub/.identity-scan.json",
        ".identity-scan.json.bak",
        "xidentity-scan.json",
        "sub/.secret-scan.json",
        ".secret-scan.json.bak",
        // Near misses for package/lock/workspace manifests & dotfiles
        "runtime/my.nvmrc",
        "runtime/.nvmrc.bak",
        ".nvmrc.example",
        "mypackage.json",
        "runtime/mypackage.json",
        "package.json.bak",
        "package-lock.json.bak",
        "package-lock-2.json",
        "mynpm-shrinkwrap.json",
        "npm-shrinkwrap.json.bak",
        "mypnpm-lock.yaml",
        "pnpm-lock.yaml.bak",
        "pnpm-workspace.yml.bak",
        "mypnpm-workspace.yml",
        "my.npmrc",
        "runtime/.npmrc.example",
        "runtime/a.pnpmfile.cjs",
        "runtime/.pnpmfile.cjs.bak",
        "runtime/my.oxlintrc.json",
        "runtime/.oxlintrc.json5",
        "runtime/my.oxfmtrc.jsonc",
        "runtime/.oxfmtrc.json5",
        "runtime/my.prettierignore",
        "runtime/.prettierignore.bak",
        "runtime/my.gitattributes",
        "runtime/.gitattributes.bak",
        "sub/my.gitmodules",
        "sub/.gitmodules.bak",
        "runtime/my.node-version",
        "runtime/.node-version.bak",
        "my.env",
        "runtime/my.env",
        ".envrc",
        "runtime/.envrc",
        ".env/config",
        "runtime/src/infra/env.test.ts",
        // Near misses for tsconfig, vitest, and tool config files
        "mytsconfig.json",
        "tsconfig.jsonc",
        "runtime/tsconfig/sub.json",
        "myvitest.config.ts",
        "runtime/vitest-dir/helper.ts",
        "ui/myvite.config.ts",
        "ui/vite/sub.config.ts",
        "ui/vite.config.yaml",
        "ui/viteXconfig.ts",
        "ui/myplaywright.config.ts",
        "ui/playwright.config.yaml",
        "ui/myeslint.config.js",
        "ui/eslint.config.yaml",
        "ui/mypostcss.config.js",
        "ui/postcss.config.yaml",
        "ui/mytailwind.config.ts",
        "ui/tailwind/sub.config.ts",
        "ui/tailwind.config.yaml",
        "runtime/mytsdown.config.ts",
        "runtime/tsdown.config.yaml",
        "packages/web-sdk/mytsup.config.ts",
        "packages/web-sdk/tsup.config.yaml",
        "runtime/myoxlint.config.ts",
        "runtime/oxlint.config.yaml",
        "runtime/myoxfmt.config.ts",
        "runtime/oxfmt.config.yaml",
        // Near misses for subtree folders
        "other/runtime/patches/dep.patch",
        "runtime/patches-old/dep.patch",
        "other/runtime/scripts/build.mjs",
        "runtime/scripts-old/build.mjs",
        "packages/other/scripts/gen.mjs",
        "packages/web-sdk/scripts-old/gen.mjs",
        "services/other/scripts/check.sh",
        "platform-tests/scripts-old/run.mjs",
        "platform-tests/helpers-old/foo.ts",
        "ui/scripts-old/check.mjs",
        // Near misses for test harness files & CI workflow tests
        "runtime/test/setup.tsx",
        "runtime/test/sub/setup.ts",
        "runtime/test/global-setup.tsx",
        "runtime/test/non-isolated-runner.js",
        "runtime/test/test-env.tsx",
        "runtime/test/sub/test-env.ts",
        "runtime/test/git-hooks-pre-commit.test.tsx",
        "runtime/test/helpers-extra/env.ts",
        "platform-tests/sub/setup.ts",
        "platform-tests/setup.tsx",
        "platform-tests/unit/my-ci-foo.test.ts",
        "platform-tests/unit/ci-foo/bar.test.ts",
        "platform-tests/unit/ci-foo.test.tsx",
        "ui/src/testing/setup.ts",
        "ui/src/App.test.tsx",
        "runtime/src/scripts/my-ci-foo.test.ts",
        "runtime/src/scripts/ci-foo/bar.test.ts",
        "runtime/src/scripts/ci-foo.test.tsx",
        "runtime/src/scripts/other.test.ts",
        // Ordinary contributor files
        "README.md",
        "docs/technical/develop/contributing.md",
        "runtime/src/index.ts",
        "ui/src/App.tsx",
      ];

      for (const p of shouldMatch) {
        expect(matches(p), `expected restricted match for ${p}`).toBe(true);
      }
      for (const p of shouldNotMatch) {
        expect(matches(p), `expected non-match for ${p}`).toBe(false);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
