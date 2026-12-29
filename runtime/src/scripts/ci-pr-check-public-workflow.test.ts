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
    // Every other job sits behind the gate (directly or via plan), and check-landing
    // requires gate to have succeeded so private-repo automatic events stay dormant.
    expect(workflow.jobs?.plan?.needs).toEqual(["gate"]);
    expect(workflow.jobs?.["check-landing"]?.if).toBe("${{ !cancelled() && needs.gate.result == 'success' }}");
    // Public fork PRs must be allowed on GitHub-hosted runners (gated by GitHub's approval setting).
    expect(operativeText).not.toContain("head.repo.full_name == github.repository");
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

    // check-landing fails red whenever plan did not succeed (e.g. secret scan failure).
    const aggregateStep = (gateJob?.steps ?? []).find((step) => step.name === "Verify all planned checks passed");
    expect(aggregateStep?.run).toContain('if [ "$PLAN_RESULT" != "success" ]; then');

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

  it("scans the lines each commit in the PR or push adds for secrets, before any install, without printing values", () => {
    const planSteps = workflow.jobs?.plan?.steps ?? [];
    const names = planSteps.map((step) => step.name ?? step.uses ?? "");
    const scanAt = names.indexOf("Scan added lines for secrets");
    expect(scanAt).toBeGreaterThan(names.indexOf("Resolve diff base"));
    expect(scanAt).toBeLessThan(names.indexOf("Plan checks"));
    // No install happens anywhere in the plan job before or after secret scanning.
    expect(planSteps.some((step) => step.run && /\b(pnpm|npm)\b.*\b(install|ci)\b/.test(step.run))).toBe(false);
    const scan = planSteps[scanAt];
    // Runs on every event the job runs on: no step-level condition can skip it.
    expect(scan?.if).toBeUndefined();
    expect(scan?.run).toContain("set -euo pipefail");
    expect(scan?.run).toContain(
      'node "$SCAN_SCRIPT" --config "$SCAN_CONFIG" --range "${BASE}..${SCAN_HEAD}" --hide-values',
    );
    // A pull request is scanned up to its own head commit (HEAD^2 of the merge ref), so merges
    // inside the PR are read too, with its base commit's scanner and allowlist, never its own;
    // a base without them fails the step rather than falling back to the PR's copies.
    expect(scan?.run).toContain('SCAN_HEAD="$(git rev-parse HEAD^2)"');
    expect(scan?.run).toMatch(/::error::[^\n]*\n\s*exit 1\n/);
    expect(scan?.run).toContain('git show "${BASE}:scripts/secret-scan.mjs" > "$SCAN_SCRIPT"');
    expect(scan?.run).toContain('git show "${BASE}:.secret-scan.json" > "$SCAN_CONFIG"');
    expect(scan?.run).not.toContain("|| true");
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
