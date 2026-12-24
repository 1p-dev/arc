/**
 * Pins the GitHub-hosted public PR/main check (`.github/workflows/pr-check-public.yml`)
 * and its README Checks badge (Q7).
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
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
  name?: string;
  uses?: string;
  with?: Record<string, unknown>;
  run?: string;
  if?: string;
};

type WorkflowJob = {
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
      expect(job["timeout-minutes"], id).toBeGreaterThanOrEqual(90);
    }
    expect(operativeText).not.toMatch(/self-hosted|runner-host/);
    expect(serializedWorkflow).not.toMatch(/self-hosted|runner-host/);
  });

  it("guards automatic triggers to public repos while allowing workflow_dispatch and fork PRs", () => {
    for (const [id, job] of jobs) {
      expect(job.if, id).toBe(
        "(!github.event.repository.private || github.event_name == 'workflow_dispatch') && (github.event_name != 'pull_request' || !github.event.pull_request.draft)",
      );
    }
    // Public fork PRs must be allowed on GitHub-hosted runners (gated by GitHub's approval setting).
    expect(operativeText).not.toContain("head.repo.full_name == github.repository");
  });

  it("mirrors PR #1294 hardening: contents:read, persist-credentials:false, zero secrets, no script injection", () => {
    expect(workflow.permissions).toEqual({ contents: "read" });
    expect(operativeText).not.toMatch(/secrets\.|GITHUB_TOKEN|id-token|:\s*write\b/);
    expect(serializedWorkflow).not.toMatch(/secrets\.|GITHUB_TOKEN|id-token|"write"/);

    for (const [id, job] of jobs) {
      const checkouts = (job.steps ?? []).filter((step) => step.uses?.startsWith("actions/checkout@"));
      expect(checkouts.length, `${id} checkout`).toBeGreaterThan(0);
      for (const checkout of checkouts) {
        expect(checkout.with?.["persist-credentials"], id).toBe(false);
        expect(checkout.with?.["fetch-depth"], id).toBe(0);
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

  it("handles browser-lane PRs by installing Playwright Chromium instead of failing (T-1211)", () => {
    expect(text).toContain("runner image: browser");
    expect(text).toContain("NEEDS_BROWSER=1");
    expect(text).toContain("playwright-core install --with-deps chromium chromium-headless-shell");
    expect(text).toContain('bash scripts/check-landing.sh --since "$BASE"');
  });

  it("scans the lines each commit in the PR or push adds for secrets, before any install, without printing values", () => {
    const steps = workflow.jobs?.["check-landing"]?.steps ?? [];
    const names = steps.map((step) => step.name ?? step.uses ?? "");
    const scanAt = names.indexOf("Scan added lines for secrets");
    expect(scanAt).toBeGreaterThan(names.indexOf("Resolve diff base"));
    expect(scanAt).toBeLessThan(names.indexOf("Install core dependencies"));
    const scan = steps[scanAt];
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
