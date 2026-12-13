/**
 * Where every GitHub workflow job runs, and who can make it run.
 *
 * Two rules, read from the parsed workflow files (A-1130-01, 30 Nov 2026):
 *
 * 1. OUR OWN BUILD SERVER BY DEFAULT. Frank, 27 Nov 2026: "as much CI as
 *    possible should run on the build server", and GitHub-hosted runners only
 *    for what the box cannot do. Every job runs on the box's labels, except a
 *    short named list that is hosted by design (the Vault build, the npm
 *    publish) or that runs on another of our machines (models.1p.dev's
 *    publish). A job may leave the box only through the one dispatch-only
 *    form, so a tag push or any other event stays on the box whatever an
 *    input says:
 *      ${{ github.event_name == 'workflow_dispatch' && inputs.runner == 'hosted' && 'ubuntu-24.04' || fromJSON('["self-hosted", "<box label>"]') }}
 *
 * 2. NO FORK PULL REQUEST REACHES OUR RUNNERS. Self-hosted runners must never
 *    run code from someone else's fork (Frank, 27 Nov 2026). A workflow may
 *    start on push, workflow_dispatch, workflow_call or schedule, which only
 *    people with write access can cause. pull_request is allowed only when
 *    every job that is not hosted carries the own-branch guard. The triggers
 *    that run with this repository's secrets on an outsider's event
 *    (pull_request_target, workflow_run, issue_comment and the rest) are
 *    refused outright.
 *
 * What this cannot see: a workflow file a fork PR brings with it. On a public
 * repository GitHub runs the PR's own workflow files for pull_request, so the
 * fence for those is in the settings (the runner group limited to private
 * repositories, no repository-level runners, approval for outside
 * contributors), not here.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const WORKFLOWS = [resolve(process.cwd(), ".github/workflows"), resolve(process.cwd(), "../.github/workflows")].find(
  (dir) => existsSync(dir),
);

/** The build box's labels, all served by the NAS minter: runner-host is its PR-first label (pr-check.yml). */
const BOX_LABELS = new Set(["runner-host", "runner-host", "runner-host"]);
/** Jobs that are GitHub-hosted on purpose: they hold publishing rights the box must never have. */
const HOSTED_BY_DESIGN = new Set([
  "player-one-vault-build.yml:build_and_publish",
  "web-sdk-publish.yml:publish",
  // The UI CDN's R2 write key, a publishing credential: no runner-host job may hold it (Ops' rule; Mai, under
  // Frank's word, 30 Nov 2026). These two are the only jobs given it; see UI_ASSETS_R2_JOBS below.
  "ui-build.yml:ui-assets-cdn",
  "ui-assets-backfill.yml:copy",
  // Public PR identity-boundary check (T-934961ddbbd1, open-source N3): runs on fork PRs with contents:read
  // and zero secrets, so it must run on GitHub-hosted ubuntu-24.04 rather than self-hosted runners.
  "identity-scan.yml:identity-scan",
  // Public PR and main-branch check (T-1213, open-source N3 / Q7): runs on fork PRs with contents:read
  // and zero secrets, gated to public repos (plus workflow_dispatch), so it must run on GitHub-hosted ubuntu-24.04.
  "pr-check-public.yml:check-landing",
]);
/** The only jobs that may name the UI CDN's R2 secrets, each also in HOSTED_BY_DESIGN. */
const UI_ASSETS_R2_JOBS = new Set(["ui-build.yml:ui-assets-cdn", "ui-assets-backfill.yml:copy"]);
/** Jobs on another machine of ours, by its own label. */
const OTHER_SELF_HOSTED = new Map([["models-publish.yml:publish", "runner-host"]]);
const DISPATCH_HOSTED =
  /^\$\{\{ github\.event_name == 'workflow_dispatch' && inputs\.runner == 'hosted' && 'ubuntu-24\.04' \|\| fromJSON\('\["self-hosted", "([a-z0-9-]+)"\]'\) \}\}$/;
const SAFE_TRIGGERS = new Set(["push", "workflow_dispatch", "workflow_call", "schedule"]);
const OWN_BRANCH_GUARD =
  "github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository";

type Job = { "runs-on"?: unknown; uses?: string; if?: string; with?: Record<string, unknown> };
type Workflow = { on?: unknown; jobs?: Record<string, Job> };

function triggers(workflow: Workflow): string[] {
  const on = workflow.on;
  if (typeof on === "string") {
    return [on];
  }
  if (Array.isArray(on)) {
    return on.map(String);
  }
  return on && typeof on === "object" ? Object.keys(on) : [];
}

function inputsOf(workflow: Workflow, trigger: string): Record<string, Record<string, unknown>> {
  const on = workflow.on as Record<string, { inputs?: Record<string, Record<string, unknown>> } | null> | undefined;
  return (on && typeof on === "object" && !Array.isArray(on) && on[trigger]?.inputs) || {};
}

/** The workflow's `runner` input is the dispatch-only choice, defaulting to the box. */
function runnerInputProblems(workflow: Workflow): string[] {
  const problems: string[] = [];
  for (const trigger of ["workflow_dispatch", "workflow_call"]) {
    const input = inputsOf(workflow, trigger).runner;
    if (!input) {
      continue;
    }
    if (input.default !== "runner-host") {
      problems.push(`${trigger} input runner must default to runner-host`);
    }
    if (trigger === "workflow_dispatch" && JSON.stringify(input.options) !== JSON.stringify(["runner-host", "hosted"])) {
      problems.push("workflow_dispatch input runner must offer exactly runner-host and hosted");
    }
  }
  if (!inputsOf(workflow, "workflow_dispatch").runner && !inputsOf(workflow, "workflow_call").runner) {
    problems.push("a job asks for inputs.runner but the workflow has no runner input");
  }
  return problems;
}

type Placement = { kind: "box" | "dispatch-hosted" | "hosted" | "other-self-hosted" | "unknown"; detail: string };

function placementOf(runsOn: unknown): Placement {
  const labels = Array.isArray(runsOn) ? runsOn.map(String) : typeof runsOn === "string" ? [runsOn] : [];
  if (labels.length === 0) {
    return { kind: "unknown", detail: JSON.stringify(runsOn) };
  }
  if (labels.length === 1 && labels[0].includes("${{")) {
    const match = DISPATCH_HOSTED.exec(labels[0]);
    if (match && BOX_LABELS.has(match[1])) {
      return { kind: "dispatch-hosted", detail: match[1] };
    }
    return { kind: "unknown", detail: labels[0] };
  }
  if (labels.length === 1 && /^ubuntu-\d{2}\.\d{2}$/.test(labels[0])) {
    return { kind: "hosted", detail: labels[0] };
  }
  if (labels.length === 2 && labels[0] === "self-hosted") {
    return { kind: BOX_LABELS.has(labels[1]) ? "box" : "other-self-hosted", detail: labels[1] };
  }
  return { kind: "unknown", detail: labels.join(", ") };
}

/** Every job off the box, other than by the dispatch-only form or the named lists. */
function runnerProblems(name: string, workflow: Workflow): string[] {
  const problems: string[] = [];
  let asksForRunner = false;
  for (const [id, job] of Object.entries(workflow.jobs ?? {})) {
    const key = `${name}:${id}`;
    if (job.uses) {
      // A call passes the runner choice on, or nothing (the callee's default: the box).
      const passed = job.with?.runner;
      if (passed !== undefined) {
        if (passed !== "${{ inputs.runner || 'runner-host' }}") {
          problems.push(`${key}: passes runner ${JSON.stringify(passed)}`);
        }
        asksForRunner = true;
      }
      continue;
    }
    const placement = placementOf(job["runs-on"]);
    switch (placement.kind) {
      case "box":
        break;
      case "dispatch-hosted":
        asksForRunner = true;
        break;
      case "hosted":
        if (!HOSTED_BY_DESIGN.has(key)) {
          problems.push(`${key}: runs on GitHub-hosted ${placement.detail}`);
        }
        break;
      case "other-self-hosted":
        if (OTHER_SELF_HOSTED.get(key) !== placement.detail) {
          problems.push(`${key}: runs on [self-hosted, ${placement.detail}]`);
        }
        break;
      default:
        problems.push(`${key}: runs-on ${placement.detail} is neither the box nor the dispatch-only hosted form`);
    }
  }
  if (asksForRunner) {
    problems.push(...runnerInputProblems(workflow).map((p) => `${name}: ${p}`));
  }
  return problems;
}

function guarded(condition: string | undefined): boolean {
  if (!condition) {
    return false;
  }
  const bare = bareExpression(condition);
  // An if that is not one whole ${{ }} (text after it, or a second one) is a
  // non-empty string to GitHub, so it is always true.
  if (!wholeExpression(bare)) {
    return false;
  }
  if (bare === OWN_BRANCH_GUARD) {
    return true;
  }
  const head = `(${OWN_BRANCH_GUARD}) && `;
  // The rest is joined by && only: a top-level || would let it pass without the guard.
  return bare.startsWith(head) && topLevel(bare.slice(head.length)).balanced && !topLevel(bare.slice(head.length)).or;
}

/** The expression inside ${{ }}, or the bare text `if:` takes as one. */
function bareExpression(condition: string): string {
  return condition
    .replace(/^\$\{\{\s*/, "")
    .replace(/\s*\}\}$/, "")
    .trim();
}

/** False when the text left after bareExpression still holds an expression marker. */
function wholeExpression(bare: string): boolean {
  return !bare.includes("${{") && !bare.includes("}}");
}

/** Whether an expression's parentheses balance, and its top-level && and || (outside parentheses and quotes). */
function topLevel(expression: string): { balanced: boolean; or: boolean; and: string[] } {
  let depth = 0;
  let quote = false;
  let or = false;
  let start = 0;
  const and: string[] = [];
  for (let i = 0; i < expression.length; i++) {
    const c = expression[i];
    if (c === "'") {
      quote = !quote;
    } else if (!quote && c === "(") {
      depth++;
    } else if (!quote && c === ")") {
      depth--;
      if (depth < 0) {
        return { balanced: false, or, and };
      }
    } else if (!quote && depth === 0 && expression.startsWith("||", i)) {
      or = true;
    } else if (!quote && depth === 0 && expression.startsWith("&&", i)) {
      and.push(expression.slice(start, i).trim());
      start = i + 2;
      i++;
    }
  }
  and.push(expression.slice(start).trim());
  return { balanced: depth === 0 && !quote, or, and };
}

/** Triggers an outsider can cause, and jobs a fork pull request could put on our runners. */
function forkTrustProblems(name: string, workflow: Workflow): string[] {
  const problems: string[] = [];
  const on = triggers(workflow);
  if (on.length === 0) {
    problems.push(`${name}: no trigger`);
  }
  for (const trigger of on) {
    if (!SAFE_TRIGGERS.has(trigger) && trigger !== "pull_request") {
      problems.push(`${name}: trigger ${trigger} is refused`);
    }
  }
  if (on.includes("pull_request")) {
    for (const [id, job] of Object.entries(workflow.jobs ?? {})) {
      // A called workflow runs in the caller's context, so the call needs the guard too.
      const hosted = !job.uses && placementOf(job["runs-on"]).kind === "hosted";
      if (!hosted && !guarded(job.if)) {
        problems.push(`${name}:${id}: reachable from a fork pull request without the own-branch guard`);
      }
    }
  }
  return problems;
}

function workflowFiles(): Array<[string, Workflow]> {
  return readdirSync(WORKFLOWS!)
    .filter((name) => /\.ya?ml$/.test(name))
    .map((name) => [name, parse(readFileSync(join(WORKFLOWS!, name), "utf8")) as Workflow]);
}

const fixture = (text: string) => parse(text) as Workflow;

describe("every workflow job runs on the build box unless a dispatch asks for hosted", () => {
  it("finds the workflows", () => {
    expect(WORKFLOWS, "could not find .github/workflows").toBeDefined();
    expect(workflowFiles().length).toBeGreaterThan(0);
  });

  it("has no job off the box outside the named lists and the dispatch-only form", () => {
    expect(workflowFiles().flatMap(([name, workflow]) => runnerProblems(name, workflow))).toEqual([]);
  });

  it("gives every release image build and the release check the dispatch-only hosted choice", () => {
    const all = new Map(workflowFiles());
    for (const name of ["gateway-build.yml", "ui-build.yml", "voice-bot-build.yml", "search-indexer-build.yml"]) {
      const workflow = all.get(name)!;
      expect(placementOf(workflow.jobs!["build-and-push"]["runs-on"]), name).toEqual({
        kind: "dispatch-hosted",
        detail: "runner-host",
      });
      expect(workflow.jobs!.release_on_main.with?.runner, name).toBe("${{ inputs.runner || 'runner-host' }}");
      expect(inputsOf(workflow, "workflow_dispatch").runner?.default, name).toBe("runner-host");
    }
    const gate = all.get("release-on-main.yml")!;
    expect(placementOf(gate.jobs!.on_main["runs-on"])).toEqual({ kind: "dispatch-hosted", detail: "runner-host" });
    expect(inputsOf(gate, "workflow_call").runner).toMatchObject({
      type: "string",
      required: false,
      default: "runner-host",
    });
    // The npm publish is hosted by design and calls the check with the default: the box.
    expect(all.get("web-sdk-publish.yml")!.jobs!.release_on_main.with).toBeUndefined();
  });

  it("refuses a hosted choice that a tag push, or any event but a dispatch, could take", () => {
    const box = `fromJSON('["self-hosted", "runner-host"]')`;
    const wrong = [
      // No event check: a tag push carries no inputs today, but nothing would keep it so.
      `\${{ inputs.runner == 'hosted' && 'ubuntu-24.04' || ${box} }}`,
      `\${{ github.event.inputs.runner == 'hosted' && 'ubuntu-24.04' || ${box} }}`,
      // Hosted by default, the box only when asked.
      `\${{ inputs.runner == 'runner-host' && ${box} || 'ubuntu-24.04' }}`,
      `\${{ github.event_name == 'workflow_dispatch' && inputs.runner == 'hosted' && 'ubuntu-latest' || ${box} }}`,
      `\${{ github.event_name == 'workflow_dispatch' && inputs.runner == 'hosted' && 'ubuntu-24.04' || fromJSON('["self-hosted", "mai-battery"]') }}`,
      `\${{ inputs.runners == 'box' && fromJSON('["self-hosted", "runner-host"]') || matrix.entry.pool == 'hosted' && 'ubuntu-24.04' || fromJSON('["self-hosted", "mai-battery"]') }}`,
    ];
    for (const runsOn of wrong) {
      const workflow: Workflow = {
        on: {
          workflow_dispatch: {
            inputs: { runner: { type: "choice", default: "runner-host", options: ["runner-host", "hosted"] } },
          },
        },
        jobs: { build: { "runs-on": runsOn } },
      };
      expect(runnerProblems("x.yml", workflow), runsOn).toEqual([
        `x.yml:build: runs-on ${runsOn} is neither the box nor the dispatch-only hosted form`,
      ]);
    }
  });

  it("refuses a runner input that defaults to hosted, and a hosted job outside the named list", () => {
    const workflow = fixture(`
on:
  workflow_dispatch:
    inputs:
      runner:
        type: choice
        default: hosted
        options: [hosted, runner-host]
jobs:
  build:
    runs-on: \${{ github.event_name == 'workflow_dispatch' && inputs.runner == 'hosted' && 'ubuntu-24.04' || fromJSON('["self-hosted", "runner-host"]') }}
  lint:
    runs-on: ubuntu-24.04
  deploy:
    runs-on: [self-hosted, runner-host]
`);
    expect(runnerProblems("x.yml", workflow)).toEqual([
      "x.yml:lint: runs on GitHub-hosted ubuntu-24.04",
      "x.yml:deploy: runs on [self-hosted, runner-host]",
      "x.yml: workflow_dispatch input runner must default to runner-host",
      "x.yml: workflow_dispatch input runner must offer exactly runner-host and hosted",
    ]);
  });
});

describe("no fork pull request reaches our runners", () => {
  it("has no workflow an outsider can start, and none a fork pull request reaches unguarded", () => {
    expect(workflowFiles().flatMap(([name, workflow]) => forkTrustProblems(name, workflow))).toEqual([]);
  });

  it("refuses the triggers that run on an outsider's event", () => {
    for (const trigger of [
      "pull_request_target",
      "workflow_run",
      "issue_comment",
      "issues",
      "pull_request_review",
      "pull_request_review_comment",
      "discussion_comment",
      "merge_group",
      "repository_dispatch",
    ]) {
      expect(
        forkTrustProblems("x.yml", { on: { [trigger]: null }, jobs: { a: { "runs-on": "ubuntu-24.04" } } }),
        trigger,
      ).toEqual([`x.yml: trigger ${trigger} is refused`]);
      expect(forkTrustProblems("x.yml", { on: [trigger], jobs: {} }), trigger).toEqual([
        `x.yml: trigger ${trigger} is refused`,
      ]);
      expect(forkTrustProblems("x.yml", { on: trigger, jobs: {} }), trigger).toEqual([
        `x.yml: trigger ${trigger} is refused`,
      ]);
    }
  });

  it("lets pull_request reach the box only through the own-branch guard", () => {
    const workflow = fixture(`
on: [pull_request, workflow_dispatch]
jobs:
  guarded:
    if: \${{ ${OWN_BRANCH_GUARD} }}
    runs-on: [self-hosted, runner-host]
  guarded_and_more:
    if: (${OWN_BRANCH_GUARD}) && github.ref == 'refs/heads/main'
    runs-on: [self-hosted, runner-host]
  hosted:
    runs-on: ubuntu-24.04
  unguarded:
    runs-on: [self-hosted, runner-host]
  widened:
    if: ${OWN_BRANCH_GUARD} || github.actor == 'someone'
    runs-on: [self-hosted, runner-host]
  widened_after:
    if: (${OWN_BRANCH_GUARD}) && false || true
    runs-on: [self-hosted, runner-host]
  unbalanced:
    if: (${OWN_BRANCH_GUARD}) && (true
    runs-on: [self-hosted, runner-host]
  trailing_text:
    if: \${{ (${OWN_BRANCH_GUARD}) && x }}x
    runs-on: [self-hosted, runner-host]
  two_expressions:
    if: \${{ (${OWN_BRANCH_GUARD}) && x }} && \${{ true }}
    runs-on: [self-hosted, runner-host]
  grouped_or:
    if: (${OWN_BRANCH_GUARD}) && (github.ref == 'refs/heads/main' || github.ref == 'refs/heads/next')
    runs-on: [self-hosted, runner-host]
  only_named_repo:
    if: github.repository == '1p-dev/arc'
    runs-on: [self-hosted, runner-host]
  steerable:
    if: \${{ ${OWN_BRANCH_GUARD} }}x
    runs-on: \${{ github.event_name == 'workflow_dispatch' && inputs.runner == 'hosted' && 'ubuntu-24.04' || fromJSON('["self-hosted", "runner-host"]') }}
  called:
    uses: ./.github/workflows/release-on-main.yml
`);
    expect(forkTrustProblems("x.yml", workflow)).toEqual([
      "x.yml:unguarded: reachable from a fork pull request without the own-branch guard",
      "x.yml:widened: reachable from a fork pull request without the own-branch guard",
      "x.yml:widened_after: reachable from a fork pull request without the own-branch guard",
      "x.yml:unbalanced: reachable from a fork pull request without the own-branch guard",
      "x.yml:trailing_text: reachable from a fork pull request without the own-branch guard",
      "x.yml:two_expressions: reachable from a fork pull request without the own-branch guard",
      "x.yml:only_named_repo: reachable from a fork pull request without the own-branch guard",
      "x.yml:steerable: reachable from a fork pull request without the own-branch guard",
      "x.yml:called: reachable from a fork pull request without the own-branch guard",
    ]);
  });

  it("names pull_request in the map form and checks it there too", () => {
    const workflow = fixture(`
on:
  pull_request:
    branches: [main]
jobs:
  test:
    runs-on: [self-hosted, runner-host]
`);
    expect(forkTrustProblems("x.yml", workflow)).toEqual([
      "x.yml:test: reachable from a fork pull request without the own-branch guard",
    ]);
  });
});

/** Jobs of a tag-triggered workflow that could run after the release check failed. */
function gateProblems(name: string, workflow: Workflow): string[] {
  const on = workflow.on as Record<string, { tags?: unknown } | null> | undefined;
  if (!on || typeof on !== "object" || Array.isArray(on) || !on.push?.tags) {
    return [];
  }
  const problems: string[] = [];
  for (const [id, job] of Object.entries(workflow.jobs ?? {})) {
    if (id === "release_on_main" || !job.if) {
      continue;
    }
    // Without a status function GitHub runs a job only when everything it needs
    // passed. always(), cancelled(), failure() or success() replaces that, so the
    // job must then require the check's success itself, as a top-level && term.
    const bare = bareExpression(job.if);
    if (!wholeExpression(bare)) {
      problems.push(`${name}:${id}: its if is not one expression, so it is always true`);
      continue;
    }
    if (!/\b(always|cancelled|failure|success)\(\)/.test(bare)) {
      continue;
    }
    const parts = topLevel(bare);
    if (!parts.balanced || parts.or || !parts.and.includes("needs.release_on_main.result == 'success'")) {
      problems.push(`${name}:${id}: may run after release_on_main failed`);
    }
  }
  return problems;
}

/** run: scripts with an expression a dispatcher or a pull request author writes, pasted in as code. */
function injectionProblems(name: string, workflow: Workflow): string[] {
  const problems: string[] = [];
  for (const [id, job] of Object.entries(workflow.jobs ?? {})) {
    for (const step of (job as { steps?: Array<{ name?: string; run?: string }> }).steps ?? []) {
      if (step.run && /\$\{\{\s*(github\.event\.|inputs\.|github\.head_ref)/.test(step.run)) {
        problems.push(`${name}:${id}: step "${step.name ?? "(unnamed)"}" pastes an input into its script`);
      }
    }
  }
  return problems;
}

describe("every tag build waits for the release check to pass", () => {
  it("has no job that a status function lets run past a failed release_on_main", () => {
    expect(workflowFiles().flatMap(([name, workflow]) => gateProblems(name, workflow))).toEqual([]);
  });

  it("refuses always(), and an || beside the check, and accepts the check as a top-level term", () => {
    const workflow = fixture(`
on:
  push:
    tags: ['v*']
jobs:
  release_on_main:
    uses: ./.github/workflows/release-on-main.yml
  plain:
    needs: [release_on_main]
    if: github.event_name != 'workflow_dispatch'
    runs-on: [self-hosted, runner-host]
  checked:
    needs: [release_on_main, other]
    if: \${{ !cancelled() && needs.release_on_main.result == 'success' && needs.other.result != 'failure' }}
    runs-on: [self-hosted, runner-host]
  always:
    needs: [release_on_main]
    if: always()
    runs-on: [self-hosted, runner-host]
  or_beside:
    needs: [release_on_main]
    if: \${{ always() && needs.release_on_main.result == 'success' || true }}
    runs-on: [self-hosted, runner-host]
  nested:
    needs: [release_on_main]
    if: \${{ !cancelled() && (needs.release_on_main.result == 'success' || true) }}
    runs-on: [self-hosted, runner-host]
  split:
    needs: [release_on_main]
    if: \${{ needs.release_on_main.result == 'success' }} && \${{ false }}
    runs-on: [self-hosted, runner-host]
`);
    expect(gateProblems("x.yml", workflow)).toEqual([
      "x.yml:always: may run after release_on_main failed",
      "x.yml:or_beside: may run after release_on_main failed",
      "x.yml:nested: may run after release_on_main failed",
      "x.yml:split: its if is not one expression, so it is always true",
    ]);
  });
});

describe("no workflow pastes an input into a script", () => {
  it("passes every input and event field to run: scripts through env", () => {
    expect(workflowFiles().flatMap(([name, workflow]) => injectionProblems(name, workflow))).toEqual([]);
  });

  it("finds one pasted in", () => {
    const workflow = fixture(`
on: workflow_dispatch
jobs:
  build:
    runs-on: [self-hosted, runner-host]
    steps:
      - name: Resolve
        run: TAG="\${{ github.event.inputs.tag }}"
      - name: Safe
        env:
          INPUT_TAG: \${{ github.event.inputs.tag }}
        run: TAG="$INPUT_TAG"
`);
    expect(injectionProblems("x.yml", workflow)).toEqual([
      'x.yml:build: step "Resolve" pastes an input into its script',
    ]);
  });
});

/**
 * Where a job could read the UI CDN's R2 key: by its name (expression contexts and property names are
 * case-insensitive, so any case), or every secret at once (toJSON(secrets), or secrets[...] with a computed name).
 * A workflow-level env reaches every job of the file. A called workflow's own jobs are checked in its own file.
 */
const R2_NAME = /ui_assets_r2_/i;
const BULK_READ = /tojson\s*\(\s*secrets\s*\)|\bsecrets\s*\[/i;

/** Jobs that could read the R2 key outside the named list, and named jobs that are not GitHub-hosted or are gone. */
function uiAssetsR2Problems(
  files: Array<[string, Workflow]>,
  named: ReadonlySet<string> = UI_ASSETS_R2_JOBS,
): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const [name, workflow] of files) {
    const top = JSON.stringify((workflow as { env?: unknown }).env ?? {});
    if (R2_NAME.test(top) || BULK_READ.test(top)) {
      problems.push(`${name}: its workflow-level env reaches every job with the R2 key`);
    }
    for (const [id, job] of Object.entries(workflow.jobs ?? {})) {
      const key = `${name}:${id}`;
      const text = JSON.stringify(job);
      if (named.has(key)) {
        seen.add(key);
        // A hosted job may run on pull_request under the fork rule above; one holding the key never may.
        const prTriggers = triggers(workflow).filter((t) => t.startsWith("pull_request"));
        if (prTriggers.length > 0) {
          problems.push(`${key}: holds the R2 key, so its workflow must not start on ${prTriggers.join(", ")}`);
        }
        const placement = job.uses ? { kind: "a call", detail: job.uses } : placementOf(job["runs-on"]);
        if (placement.kind !== "hosted") {
          problems.push(`${key}: holds the R2 key, so it must be GitHub-hosted, not ${placement.detail}`);
        }
        continue;
      }
      if (R2_NAME.test(text)) {
        problems.push(`${key}: names UI_ASSETS_R2_* outside the named hosted jobs`);
      } else if (BULK_READ.test(text)) {
        problems.push(`${key}: reads every secret, the R2 key with them`);
      }
    }
  }
  for (const key of named) {
    if (!seen.has(key)) {
      problems.push(`${key}: named for the R2 key but not found`);
    }
  }
  return problems;
}

describe("only the named GitHub-hosted jobs hold the UI CDN's R2 key", () => {
  it("names it in no other job, and only in hosted ones", () => {
    expect(uiAssetsR2Problems(workflowFiles())).toEqual([]);
  });

  it("names it in the CDN copy of ui-build.yml and in the backfill, and nowhere in the box build", () => {
    const all = new Map(workflowFiles());
    const build = all.get("ui-build.yml")!;
    expect(JSON.stringify(build.jobs!["build-and-push"])).not.toMatch(R2_NAME);
    expect(JSON.stringify(build.jobs!["ui-assets-cdn"])).toMatch(/secrets\.UI_ASSETS_R2_ACCESS_KEY_ID/);
    expect(build.jobs!["ui-assets-cdn"]).toMatchObject({
      needs: ["build-and-push"],
      // Off until Ops sets UI_ASSETS_CDN_HOSTED on Frank's yes to the hosted minutes.
      if: "needs.build-and-push.outputs.publish == 'true' && vars.UI_ASSETS_CDN_HOSTED == 'true'",
      "continue-on-error": true,
    });
    const backfill = all.get("ui-assets-backfill.yml")!.jobs!.copy;
    expect(JSON.stringify(backfill)).toMatch(/secrets\.UI_ASSETS_R2_ACCESS_KEY_ID/);
    // Its own switch, unset until the R2 key is replaced: turning on the release copy must not arm it.
    expect(backfill.if).toBe("vars.UI_ASSETS_BACKFILL_HOSTED == 'true'");
    expect(JSON.stringify(backfill)).not.toMatch(/UI_ASSETS_CDN_HOSTED/);
    for (const key of UI_ASSETS_R2_JOBS) {
      expect(HOSTED_BY_DESIGN.has(key), key).toBe(true);
    }
    for (const name of ["ui-build.yml", "ui-assets-backfill.yml"]) {
      expect(triggers(all.get(name)!), name).not.toContain("pull_request");
    }
  });

  // Each case is its own job, which every other guard here accepts, so each line below is one guard's own proof.
  it("refuses the key on the box, in any case, by a computed name, through the file's env, and on a call", () => {
    const named = new Set(["x.yml:cdn"]);
    const key = "${{ secrets.UI_ASSETS_R2_ACCESS_KEY_ID }}";
    const files: Array<[string, Workflow]> = [
      [
        "x.yml",
        fixture(`
on: workflow_dispatch
jobs:
  cdn:
    runs-on: ubuntu-24.04
    steps:
      - env: { K: "${key}" }
        run: true
  on_box:
    runs-on: [self-hosted, runner-host]
    steps:
      - env: { K: "${key}" }
        run: true
  lower_case:
    runs-on: [self-hosted, runner-host]
    env: { K: "\${{ secrets.ui_assets_r2_secret_access_key }}" }
  dispatch_hosted:
    runs-on: \${{ github.event_name == 'workflow_dispatch' && inputs.runner == 'hosted' && 'ubuntu-24.04' || fromJSON('["self-hosted", "runner-host"]') }}
    steps:
      - env: { K: "${key}" }
        run: true
  every_secret:
    runs-on: [self-hosted, runner-host]
    steps:
      - env: { ALL: "\${{ toJSON(secrets) }}" }
        run: true
  computed_name:
    runs-on: [self-hosted, runner-host]
    steps:
      - env: { K: "\${{ secrets[format('{0}_KEY', 'X')] }}" }
        run: true
  other_hosted:
    runs-on: ubuntu-24.04
    steps:
      - env: { K: "${key}" }
        run: true
  call:
    uses: ./.github/workflows/y.yml
    secrets: { K: "${key}" }
  clean_box:
    runs-on: [self-hosted, runner-host]
    steps:
      - env: { E: "\${{ vars.UI_ASSETS_BUCKET }} \${{ secrets.GITHUB_TOKEN }}" }
        run: true
`),
      ],
      ["top.yml", fixture(`on: workflow_dispatch\nenv: { K: "${key}" }\njobs: {}`)],
    ];
    expect(uiAssetsR2Problems(files, named)).toEqual([
      "x.yml:on_box: names UI_ASSETS_R2_* outside the named hosted jobs",
      "x.yml:lower_case: names UI_ASSETS_R2_* outside the named hosted jobs",
      "x.yml:dispatch_hosted: names UI_ASSETS_R2_* outside the named hosted jobs",
      "x.yml:every_secret: reads every secret, the R2 key with them",
      "x.yml:computed_name: reads every secret, the R2 key with them",
      "x.yml:other_hosted: names UI_ASSETS_R2_* outside the named hosted jobs",
      "x.yml:call: names UI_ASSETS_R2_* outside the named hosted jobs",
      "top.yml: its workflow-level env reaches every job with the R2 key",
    ]);
  });

  it("refuses a named job whose workflow starts on a pull request, however the trigger is written", () => {
    const named = new Set(["map.yml:cdn", "list.yml:cdn", "word.yml:cdn", "target.yml:cdn", "clean.yml:cdn"]);
    const job = "jobs:\n  cdn:\n    runs-on: ubuntu-24.04\n";
    const files: Array<[string, Workflow]> = [
      ["map.yml", fixture(`on:\n  push:\n    tags: ['v*']\n  pull_request:\n    branches: [main]\n${job}`)],
      ["list.yml", fixture(`on: [workflow_dispatch, pull_request]\n${job}`)],
      ["word.yml", fixture(`on: pull_request\n${job}`)],
      ["target.yml", fixture(`on: [workflow_dispatch, pull_request_target]\n${job}`)],
      ["clean.yml", fixture(`on: [workflow_dispatch, push]\n${job}`)],
    ];
    expect(uiAssetsR2Problems(files, named)).toEqual([
      "map.yml:cdn: holds the R2 key, so its workflow must not start on pull_request",
      "list.yml:cdn: holds the R2 key, so its workflow must not start on pull_request",
      "word.yml:cdn: holds the R2 key, so its workflow must not start on pull_request",
      "target.yml:cdn: holds the R2 key, so its workflow must not start on pull_request_target",
    ]);
  });

  it("refuses a named job on the box, on the dispatch-only form, as a call, or gone", () => {
    const named = new Set(["x.yml:box", "x.yml:steerable", "x.yml:call", "x.yml:renamed"]);
    const workflow = fixture(`
on: workflow_dispatch
jobs:
  box:
    runs-on: [self-hosted, runner-host]
  steerable:
    runs-on: \${{ github.event_name == 'workflow_dispatch' && inputs.runner == 'hosted' && 'ubuntu-24.04' || fromJSON('["self-hosted", "runner-host"]') }}
  call:
    uses: ./.github/workflows/y.yml
`);
    expect(uiAssetsR2Problems([["x.yml", workflow]], named)).toEqual([
      "x.yml:box: holds the R2 key, so it must be GitHub-hosted, not runner-host",
      "x.yml:steerable: holds the R2 key, so it must be GitHub-hosted, not runner-host",
      "x.yml:call: holds the R2 key, so it must be GitHub-hosted, not ./.github/workflows/y.yml",
      "x.yml:renamed: named for the R2 key but not found",
    ]);
  });
});

describe("the workflow and runner files have a code owner", () => {
  it("names an owner for the workflows, the scripts they run and the runners' own code", () => {
    const owners = new Map(
      readFileSync(join(WORKFLOWS!, "../CODEOWNERS"), "utf8")
        .split("\n")
        .filter((line) => line.trim() && !line.trimStart().startsWith("#"))
        .map((line) => line.trim().split(/\s+/))
        .map(([path, ...who]) => [path, who] as const),
    );
    for (const path of [
      "/.github/",
      "/scripts/ci/",
      "/scripts/runners/",
      "/ops/ci-runner/",
      "/runtime/src/scripts/ci-workflow-runners.test.ts",
      "/platform-tests/unit/ci-*.test.ts",
    ]) {
      expect(owners.get(path)?.length, path).toBeGreaterThan(0);
      for (const owner of owners.get(path) ?? []) {
        expect(owner, path).toMatch(/^@[\w-]+(\/[\w-]+)?$/);
      }
    }
  });
});
