/**
 * Where every GitHub workflow job runs, and who can make it run.
 *
 * Public repository CI fence:
 *
 * 1. GITHUB-HOSTED PINNED RUNNERS ONLY. Every workflow job in this public
 *    repository runs on a pinned GitHub-hosted Ubuntu runner matching
 *    `^ubuntu-\d{2}\.\d{2}(-arm)?$` (for example `ubuntu-24.04` or
 *    `ubuntu-24.04-arm`). Zero self-hosted runners, zero dynamic `runs-on`
 *    expressions, and zero floating `-latest` labels are allowed. One
 *    exception until the repository is public: an image workflow's
 *    `build-amd64` job may take its runner from
 *    `PRIVATE_REPO_TAG_AMD64_RUNNER`, and only through
 *    `PRIVATE_TAG_AMD64_RUNS_ON`, which on a tag push to the private
 *    repository renders `["self-hosted", <label>]` and falls back to
 *    `ubuntu-24.04` everywhere else.
 *
 * 2. SAFE TRIGGERS ONLY. Workflows may trigger on `push`, `workflow_dispatch`,
 *    `workflow_call`, `schedule`, or `pull_request` (which runs on hosted
 *    runners only). Only `guard-checks.yml` may trigger on `pull_request_target`,
 *    with read-only permissions, base-only checkouts, no `needs`/`if`, and the
 *    `outsider-approval` environment expression on every job. Other triggers
 *    (`workflow_run`, `issue_comment`, etc.) are refused outright.
 *
 * 3. RELEASE GATES, ACTION PINNING, RELEASE ENVIRONMENT, NO SCRIPT INJECTION,
 *    NO PRIVATE CDN OR BULK SECRETS.
 *    Tag-triggered jobs cannot bypass `release_on_main`; every third-party
 *    `uses:` is pinned to a full 40-hex commit SHA (reusable jobs may call
 *    local `./.github/workflows/` files only); every publishing job holding
 *    `packages: write`, `contents: write`, or `id-token: write` targets
 *    `environment: release`; no `run:` block interpolates any `${{` expression;
 *    no workflow names `UI_ASSETS_R2_*` or reads secrets in bulk
 *    (`toJSON(secrets)` / `secrets[...]`); and `.github/CODEOWNERS` assigns
 *    `@1p-dev/maintainers` to CI workflows, CI scripts, and their guard tests.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const WORKFLOWS = [resolve(process.cwd(), ".github/workflows"), resolve(process.cwd(), "../.github/workflows")].find(
  (dir) => existsSync(dir),
);

const PINNED_HOSTED_UBUNTU = /^ubuntu-\d{2}\.\d{2}(-arm)?$/;
/** The one dynamic runner allowed: the private repository's own tag builds, hosted everywhere else. */
const PRIVATE_TAG_AMD64_RUNS_ON =
  "${{ github.event.repository.private && github.event_name == 'push' && vars.PRIVATE_REPO_TAG_AMD64_RUNNER && fromJSON(format('[\"self-hosted\",\"{0}\"]', vars.PRIVATE_REPO_TAG_AMD64_RUNNER)) || 'ubuntu-24.04' }}";
const PRIVATE_TAG_IMAGE_WORKFLOWS = [
  "gateway-build.yml",
  "search-indexer-build.yml",
  "ui-build.yml",
  "voice-bot-build.yml",
] as const;
const LOCAL_REUSABLE_WORKFLOW = /^\.\/\.github\/workflows\/(?!.*\.\.)[A-Za-z0-9._/-]+\.ya?ml$/;
const PINNED_ACTION_USES = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*@[0-9a-f]{40}$/;
const SAFE_TRIGGERS = new Set(["push", "workflow_dispatch", "workflow_call", "schedule", "pull_request"]);
const GUARD_CHECKS_WORKFLOW = "guard-checks.yml";
const GUARD_CHECKS_OUTSIDER_EXPR =
  "vars.TRUSTED_FORK_REPO == '' || github.event.pull_request.head.repo.full_name != vars.TRUSTED_FORK_REPO";
const GUARD_CHECKS_ENVIRONMENT = `\${{ (${GUARD_CHECKS_OUTSIDER_EXPR}) && 'outsider-approval' || '' }}`;

type Step = {
  name?: string;
  uses?: string;
  with?: Record<string, unknown>;
  run?: string;
};

type Job = {
  "runs-on"?: unknown;
  uses?: string;
  if?: string;
  needs?: string | string[];
  environment?: string | { name?: string };
  permissions?: string | Record<string, string>;
  with?: Record<string, unknown>;
  steps?: Step[];
};
type Workflow = { on?: unknown; permissions?: string | Record<string, string>; jobs?: Record<string, Job> };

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

/** Every non-reusable job must run on a pinned GitHub-hosted ubuntu-NN.NN or ubuntu-NN.NN-arm runner; reusable jobs must stay local. */
function runnerProblems(name: string, workflow: Workflow): string[] {
  const problems: string[] = [];
  for (const [id, job] of Object.entries(workflow.jobs ?? {})) {
    const key = `${name}:${id}`;
    if (job.uses !== undefined) {
      if (typeof job.uses !== "string" || !LOCAL_REUSABLE_WORKFLOW.test(job.uses)) {
        problems.push(
          `${key}: reusable workflow uses ${JSON.stringify(job.uses)} must be a local ./.github/workflows/ file`,
        );
      }
      continue;
    }
    const runsOn = job["runs-on"];
    if (
      id === "build-amd64" &&
      (PRIVATE_TAG_IMAGE_WORKFLOWS as readonly string[]).includes(name) &&
      runsOn === PRIVATE_TAG_AMD64_RUNS_ON
    ) {
      continue;
    }
    if (typeof runsOn !== "string" || !PINNED_HOSTED_UBUNTU.test(runsOn)) {
      problems.push(
        `${key}: runs-on ${JSON.stringify(runsOn)} must be a pinned GitHub-hosted runner matching ubuntu-NN.NN or ubuntu-NN.NN-arm`,
      );
    }
  }
  return problems;
}

/** Every `uses:` in a workflow (job or step) must be a local ./.github/workflows/ file or pinned to a 40-hex commit SHA. */
function actionPinProblems(name: string, workflow: Workflow): string[] {
  const problems: string[] = [];
  const isPinnedOrLocal = (uses: unknown): boolean =>
    typeof uses === "string" && (LOCAL_REUSABLE_WORKFLOW.test(uses) || PINNED_ACTION_USES.test(uses));

  for (const [id, job] of Object.entries(workflow.jobs ?? {})) {
    const key = `${name}:${id}`;
    if (job.uses !== undefined && !isPinnedOrLocal(job.uses)) {
      problems.push(
        `${key}: job uses ${JSON.stringify(job.uses)} must be local ./.github/workflows/ or pinned by 40-hex SHA`,
      );
    }
    for (const step of job.steps ?? []) {
      if (step.uses !== undefined && !isPinnedOrLocal(step.uses)) {
        problems.push(
          `${key}: step "${step.name ?? "(unnamed)"}" uses ${JSON.stringify(step.uses)} must be pinned by 40-hex SHA`,
        );
      }
    }
  }
  return problems;
}

/** Every job holding `write-all` or any `: write` permission scope must run in `environment: release`. */
function releaseEnvironmentProblems(name: string, workflow: Workflow): string[] {
  const problems: string[] = [];
  for (const [id, job] of Object.entries(workflow.jobs ?? {})) {
    const perms = job.permissions ?? workflow.permissions;
    if (!perms) {
      continue;
    }
    let writePerms: string[];
    if (typeof perms === "string") {
      if (perms.trim() !== "write-all") {
        continue;
      }
      writePerms = ["write-all"];
    } else if (typeof perms === "object") {
      writePerms = Object.entries(perms)
        .filter(([, level]) => level === "write")
        .map(([perm]) => `${perm}: write`);
      if (writePerms.length === 0) {
        continue;
      }
    } else {
      continue;
    }
    const envName = typeof job.environment === "string" ? job.environment : job.environment?.name;
    if (envName !== "release") {
      problems.push(`${name}:${id}: holds ${writePerms.join(", ")} without environment: release`);
    }
  }
  return problems;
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

/** Split an expression on top-level || outside quotes and parentheses. */
function splitTopLevelOr(expression: string): string[] {
  let depth = 0;
  let quote = false;
  let start = 0;
  const parts: string[] = [];
  for (let i = 0; i < expression.length; i++) {
    const c = expression[i];
    if (c === "'") {
      quote = !quote;
    } else if (!quote && c === "(") {
      depth++;
    } else if (!quote && c === ")") {
      depth--;
    } else if (!quote && depth === 0 && expression.startsWith("||", i)) {
      parts.push(expression.slice(start, i).trim());
      start = i + 2;
      i++;
    }
  }
  parts.push(expression.slice(start).trim());
  return parts;
}

/** True when a top-level && term gates automatic runs to public repositories (and optionally workflow_dispatch). */
function gatesPrivateRepo(term: string): boolean {
  let inner = term.trim();
  while (inner.startsWith("(") && inner.endsWith(")")) {
    const unwrapped = inner.slice(1, -1).trim();
    if (!topLevel(unwrapped).balanced) {
      break;
    }
    inner = unwrapped;
  }
  if (/^!\s*github\.event\.repository\.private$/.test(inner)) {
    return true;
  }
  const parts = topLevel(inner);
  if (!parts.balanced || !parts.or) {
    return false;
  }
  const orTerms = splitTopLevelOr(inner);
  return (
    orTerms.length === 2 &&
    orTerms.some((t) => /^!\s*github\.event\.repository\.private$/.test(t)) &&
    orTerms.some((t) => /^github\.event_name\s*==\s*'workflow_dispatch'$/.test(t))
  );
}

/** Triggers allowed per workflow, with strict guards for guard-checks.yml's pull_request_target. */
function triggerTrustProblems(name: string, workflow: Workflow): string[] {
  const problems: string[] = [];
  const on = triggers(workflow);
  if (on.length === 0) {
    problems.push(`${name}: no trigger`);
  }
  for (const trigger of on) {
    if (trigger === "pull_request_target" && name === GUARD_CHECKS_WORKFLOW) {
      continue;
    }
    if (!SAFE_TRIGGERS.has(trigger)) {
      problems.push(`${name}: trigger ${trigger} is refused`);
    }
  }
  if (on.includes("pull_request_target") && name === GUARD_CHECKS_WORKFLOW) {
    if (on.length !== 1) {
      problems.push(`${name}: pull_request_target workflow must not mix other triggers`);
    }
    for (const [id, job] of Object.entries(workflow.jobs ?? {})) {
      const envName = typeof job.environment === "string" ? job.environment : job.environment?.name;
      if (envName !== GUARD_CHECKS_ENVIRONMENT) {
        problems.push(`${name}:${id}: pull_request_target job must use the outsider-approval environment expression`);
      }
      if (job.needs !== undefined || job.if !== undefined) {
        problems.push(`${name}:${id}: pull_request_target guard job must have no needs or if`);
      }
      for (const step of job.steps ?? []) {
        if (step.uses?.startsWith("actions/checkout@")) {
          if (step.with?.ref !== undefined) {
            problems.push(`${name}:${id}: pull_request_target checkout must not set ref`);
          }
          if (step.with?.["persist-credentials"] !== false) {
            problems.push(`${name}:${id}: pull_request_target checkout must set persist-credentials: false`);
          }
        }
      }
    }
  }
  return problems;
}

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

/** run: scripts must never interpolate ${{ ... }} expressions directly (pass values through env:). */
function injectionProblems(name: string, workflow: Workflow): string[] {
  const problems: string[] = [];
  for (const [id, job] of Object.entries(workflow.jobs ?? {})) {
    for (const step of job.steps ?? []) {
      if (step.run && step.run.includes("${{")) {
        problems.push(`${name}:${id}: step "${step.name ?? "(unnamed)"}" interpolates a \${{ expression in run:`);
      }
    }
  }
  return problems;
}

const AUTOMATIC_TRIGGERS = new Set(["push", "pull_request", "schedule"]);

/** Every workflow must declare read-only default permissions (`contents: read` only) at workflow level. */
function defaultPermissionProblems(name: string, workflow: Workflow): string[] {
  const perms = workflow.permissions;
  if (!perms || typeof perms !== "object" || Array.isArray(perms)) {
    return [`${name}: missing top-level permissions (must default to contents: read)`];
  }
  const entries = Object.entries(perms);
  if (entries.length !== 1 || perms.contents !== "read") {
    return [`${name}: top-level permissions ${JSON.stringify(perms)} must be strictly { contents: "read" }`];
  }
  return [];
}

/**
 * Every workflow with an automatic trigger must gate its entry jobs on
 * `!github.event.repository.private`, and no job may use `always()`,
 * `!cancelled()`, `cancelled()`, or `failure()` unless it requires an upstream
 * job's result `== 'success'` as a top-level `&&` term.
 */
function privateRepoDormancyProblems(name: string, workflow: Workflow): string[] {
  if (!triggers(workflow).some((t) => AUTOMATIC_TRIGGERS.has(t))) {
    return [];
  }
  const problems: string[] = [];
  for (const [id, job] of Object.entries(workflow.jobs ?? {})) {
    const needList = Array.isArray(job.needs) ? job.needs : job.needs ? [job.needs] : [];
    const cond = typeof job.if === "string" ? bareExpression(job.if) : "";
    const usesStatusOverride = Boolean(cond && /\b(always|cancelled|failure)\(\)/.test(cond));

    if (needList.length === 0) {
      if (!cond || !wholeExpression(cond) || !/!\s*github\.event\.repository\.private\b/.test(cond)) {
        problems.push(`${name}:${id}: entry job must gate automatic runs on !github.event.repository.private`);
      } else if (usesStatusOverride) {
        problems.push(
          `${name}:${id}: entry job cannot use always()/cancelled()/failure() in an automatic-trigger workflow`,
        );
      }
      continue;
    }

    if (!cond) {
      continue;
    }
    if (!wholeExpression(cond)) {
      problems.push(`${name}:${id}: its if is not one expression, so it can bypass private-repo dormancy`);
      continue;
    }
    if (!usesStatusOverride) {
      continue;
    }
    const needSet = new Set(needList);
    const parts = topLevel(cond);
    const requiresUpstreamSuccess =
      parts.balanced &&
      !parts.or &&
      parts.and.some((term) => {
        const match = /^needs\.([A-Za-z0-9_-]+)\.result\s*==\s*'success'$/.exec(term);
        return Boolean(match && needSet.has(match[1])) || gatesPrivateRepo(term);
      });
    if (!requiresUpstreamSuccess) {
      problems.push(
        `${name}:${id}: status function in automatic-trigger workflow must require an upstream job result == 'success'`,
      );
    }
  }
  return problems;
}

const R2_NAME = /ui_assets_r2_/i;
const BULK_READ = /tojson\s*\(\s*secrets\s*\)|\bsecrets\s*\[/i;

/** Public workflows must never name private R2 CDN keys or read secrets in bulk. */
function secretExposureProblems(files: Array<[string, Workflow]>): string[] {
  const problems: string[] = [];
  for (const [name, workflow] of files) {
    const top = JSON.stringify((workflow as { env?: unknown }).env ?? {});
    if (R2_NAME.test(top) || BULK_READ.test(top)) {
      problems.push(`${name}: its workflow-level env references private R2 or bulk secrets`);
    }
    for (const [id, job] of Object.entries(workflow.jobs ?? {})) {
      const key = `${name}:${id}`;
      const text = JSON.stringify(job);
      if (R2_NAME.test(text)) {
        problems.push(`${key}: names UI_ASSETS_R2_*`);
      }
      if (BULK_READ.test(text)) {
        problems.push(`${key}: reads secrets in bulk`);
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

describe("every public workflow job runs on a pinned GitHub-hosted ubuntu runner", () => {
  it("finds the public workflows", () => {
    expect(WORKFLOWS, "could not find .github/workflows").toBeDefined();
    const names = workflowFiles()
      .map(([name]) => name)
      .toSorted();
    expect(names).toEqual([
      "gateway-build.yml",
      "guard-checks.yml",
      "pr-check-public.yml",
      "release-on-main.yml",
      "search-indexer-build.yml",
      "ui-build.yml",
      "voice-bot-build.yml",
      "web-sdk-publish.yml",
    ]);
  });

  it("has zero self-hosted, dynamic, or floating runners in any workflow", () => {
    expect(workflowFiles().flatMap(([name, workflow]) => runnerProblems(name, workflow))).toEqual([]);
  });

  it("accepts ubuntu-NN.NN and ubuntu-NN.NN-arm and refuses self-hosted, dynamic, -latest, and remote reusable workflows", () => {
    const workflow = fixture(`
on: workflow_dispatch
jobs:
  amd64:
    runs-on: ubuntu-24.04
  arm64:
    runs-on: ubuntu-24.04-arm
  local_reusable:
    uses: ./.github/workflows/release-on-main.yml
  remote_reusable:
    uses: other-org/other-repo/.github/workflows/ci.yml@0123456789abcdef0123456789abcdef01234567
  traversal_reusable:
    uses: ./.github/workflows/../evil.yml
  non_workflow_local:
    uses: ./scripts/evil.yml
  self_hosted_custom:
    runs-on: [self-hosted, linux]
  self_hosted_docker:
    runs-on: [self-hosted, custom-docker]
  self_hosted_pr:
    runs-on: [self-hosted, custom-pr]
  self_hosted_bare:
    runs-on: self-hosted
  floating_latest:
    runs-on: ubuntu-latest
  dynamic_expr:
    runs-on: \${{ github.event_name == 'workflow_dispatch' && inputs.runner == 'hosted' && 'ubuntu-24.04' || fromJSON('["self-hosted", "custom"]') }}
  wrong_arm_suffix:
    runs-on: ubuntu-24.04-arm64
`);
    expect(runnerProblems("x.yml", workflow)).toEqual([
      'x.yml:remote_reusable: reusable workflow uses "other-org/other-repo/.github/workflows/ci.yml@0123456789abcdef0123456789abcdef01234567" must be a local ./.github/workflows/ file',
      'x.yml:traversal_reusable: reusable workflow uses "./.github/workflows/../evil.yml" must be a local ./.github/workflows/ file',
      'x.yml:non_workflow_local: reusable workflow uses "./scripts/evil.yml" must be a local ./.github/workflows/ file',
      'x.yml:self_hosted_custom: runs-on ["self-hosted","linux"] must be a pinned GitHub-hosted runner matching ubuntu-NN.NN or ubuntu-NN.NN-arm',
      'x.yml:self_hosted_docker: runs-on ["self-hosted","custom-docker"] must be a pinned GitHub-hosted runner matching ubuntu-NN.NN or ubuntu-NN.NN-arm',
      'x.yml:self_hosted_pr: runs-on ["self-hosted","custom-pr"] must be a pinned GitHub-hosted runner matching ubuntu-NN.NN or ubuntu-NN.NN-arm',
      'x.yml:self_hosted_bare: runs-on "self-hosted" must be a pinned GitHub-hosted runner matching ubuntu-NN.NN or ubuntu-NN.NN-arm',
      'x.yml:floating_latest: runs-on "ubuntu-latest" must be a pinned GitHub-hosted runner matching ubuntu-NN.NN or ubuntu-NN.NN-arm',
      `x.yml:dynamic_expr: runs-on "\${{ github.event_name == 'workflow_dispatch' && inputs.runner == 'hosted' && 'ubuntu-24.04' || fromJSON('[\\"self-hosted\\", \\"custom\\"]') }}" must be a pinned GitHub-hosted runner matching ubuntu-NN.NN or ubuntu-NN.NN-arm`,
      'x.yml:wrong_arm_suffix: runs-on "ubuntu-24.04-arm64" must be a pinned GitHub-hosted runner matching ubuntu-NN.NN or ubuntu-NN.NN-arm',
    ]);
  });
});

describe("the private repository's tag builds are armed only by their own variables", () => {
  const gateIf =
    "github.event_name == 'workflow_dispatch' || !github.event.repository.private || vars.PRIVATE_REPO_TAG_IMAGE_BUILDS == 'true'";

  /** Every place a workflow reads a repository variable, as file:path=value. */
  function variableReads(files: Array<[string, Workflow]>): string[] {
    const found: string[] = [];
    const walk = (value: unknown, at: string) => {
      if (typeof value === "string") {
        if (/\bvars\b/.test(value)) {
          found.push(`${at}=${value}`);
        }
      } else if (Array.isArray(value)) {
        value.forEach((item, index) => walk(item, `${at}[${index}]`));
      } else if (value && typeof value === "object") {
        for (const [key, item] of Object.entries(value)) {
          walk(item, `${at}.${key}`);
        }
      }
    };
    for (const [name, workflow] of files) {
      walk(workflow, name);
    }
    return found.toSorted();
  }

  it("reads only the expected repository variables in their pinned places and nowhere else", () => {
    const expected = [
      ...PRIVATE_TAG_IMAGE_WORKFLOWS.flatMap((file) => [
        `${file}.jobs.release_on_main.if=${gateIf}`,
        `${file}.jobs.release_on_main.steps[0].env.PRIVATE_TAG_IMAGE_NAMESPACE=\${{ vars.PRIVATE_REPO_TAG_IMAGE_NAMESPACE }}`,
        `${file}.jobs.release_on_main.steps[0].env.PRIVATE_TAG_SKIP_ARM64=\${{ vars.PRIVATE_REPO_TAG_SKIP_ARM64 }}`,
        `${file}.jobs.build-amd64.runs-on=${PRIVATE_TAG_AMD64_RUNS_ON}`,
      ]),
      `${GUARD_CHECKS_WORKFLOW}.jobs.secret-scan.environment=${GUARD_CHECKS_ENVIRONMENT}`,
      `${GUARD_CHECKS_WORKFLOW}.jobs.secret-scan.steps[1].env.OUTSIDER=\${{ ${GUARD_CHECKS_OUTSIDER_EXPR} }}`,
      `${GUARD_CHECKS_WORKFLOW}.jobs.identity-scan.environment=${GUARD_CHECKS_ENVIRONMENT}`,
      `${GUARD_CHECKS_WORKFLOW}.jobs.old-history.environment=${GUARD_CHECKS_ENVIRONMENT}`,
      `${GUARD_CHECKS_WORKFLOW}.jobs.old-history.steps[0].env.OUTSIDER=\${{ ${GUARD_CHECKS_OUTSIDER_EXPR} }}`,
    ].toSorted();
    expect(variableReads(workflowFiles())).toEqual(expected);

    // The raw text agrees: no other spelling (vars[...], a comment-free second read) slips past the parse.
    const raw = readdirSync(WORKFLOWS!)
      .filter((name) => /\.ya?ml$/.test(name))
      .map((name) => readFileSync(join(WORKFLOWS!, name), "utf8"))
      .join("\n");
    expect(raw).not.toMatch(/\bvars\s*\[/);
    expect(raw.match(/\bvars\.[A-Za-z0-9_]+/g)?.toSorted()).toEqual(
      [
        ...[
          // Twice in the runs-on expression: the guard and the label.
          "vars.PRIVATE_REPO_TAG_AMD64_RUNNER",
          "vars.PRIVATE_REPO_TAG_AMD64_RUNNER",
          "vars.PRIVATE_REPO_TAG_IMAGE_BUILDS",
          "vars.PRIVATE_REPO_TAG_IMAGE_NAMESPACE",
          "vars.PRIVATE_REPO_TAG_SKIP_ARM64",
        ].flatMap((name) => PRIVATE_TAG_IMAGE_WORKFLOWS.map(() => name)),
        // Twice in each of the five guard-checks expressions (unset/empty check and comparison).
        ...Array.from({ length: 10 }, () => "vars.TRUSTED_FORK_REPO"),
      ].toSorted(),
    );
  });

  it("allows the variable runner only on an image workflow's build-amd64, in exactly the guarded form", () => {
    const loose = (expr: string) => `\${{ ${expr} }}`;
    const jobs = (runsOn: Record<string, string>): Workflow => ({
      on: "workflow_dispatch",
      jobs: Object.fromEntries(Object.entries(runsOn).map(([id, value]) => [id, { "runs-on": value }])),
    });
    const workflow = jobs({ "build-amd64": PRIVATE_TAG_AMD64_RUNS_ON, "build-arm64": PRIVATE_TAG_AMD64_RUNS_ON });
    expect(runnerProblems("gateway-build.yml", workflow)).toEqual([
      `gateway-build.yml:build-arm64: runs-on ${JSON.stringify(PRIVATE_TAG_AMD64_RUNS_ON)} must be a pinned GitHub-hosted runner matching ubuntu-NN.NN or ubuntu-NN.NN-arm`,
    ]);
    expect(runnerProblems("pr-check-public.yml", workflow)).toHaveLength(2);

    const label = 'fromJSON(format(\'["self-hosted","{0}"]\', vars.PRIVATE_REPO_TAG_AMD64_RUNNER))';
    for (const variant of [
      // The plain string form: a bare label that a two-label self-hosted runner never serves.
      loose(
        "github.event.repository.private && github.event_name == 'push' && vars.PRIVATE_REPO_TAG_AMD64_RUNNER || 'ubuntu-24.04'",
      ),
      loose(`vars.PRIVATE_REPO_TAG_AMD64_RUNNER && ${label} || 'ubuntu-24.04'`),
      loose(`github.event_name == 'push' && vars.PRIVATE_REPO_TAG_AMD64_RUNNER && ${label} || 'ubuntu-24.04'`),
      loose(`github.event.repository.private && vars.PRIVATE_REPO_TAG_AMD64_RUNNER && ${label} || 'ubuntu-24.04'`),
      loose(
        `github.event.repository.private && github.event_name == 'push' && vars.PRIVATE_REPO_TAG_AMD64_RUNNER && fromJSON(vars.PRIVATE_REPO_TAG_AMD64_RUNNER) || 'ubuntu-24.04'`,
      ),
      loose(
        `github.event.repository.private && github.event_name == 'push' && vars.PRIVATE_REPO_TAG_AMD64_RUNNER && ${label} || 'ubuntu-latest'`,
      ),
    ]) {
      expect(runnerProblems("ui-build.yml", jobs({ "build-amd64": variant })), variant).toHaveLength(1);
    }
  });
});

describe("every third-party action is pinned to a 40-hex commit SHA", () => {
  it("pins every uses: across all public workflows", () => {
    expect(workflowFiles().flatMap(([name, workflow]) => actionPinProblems(name, workflow))).toEqual([]);
  });

  it("refuses unpinned tags, branches, short SHAs, and docker:// references while accepting 40-hex SHAs and local workflows", () => {
    const workflow = fixture(`
on: workflow_dispatch
jobs:
  local_call:
    uses: ./.github/workflows/release-on-main.yml
  unpinned_call:
    uses: org/repo/.github/workflows/reusable.yml@v1
  build:
    runs-on: ubuntu-24.04
    steps:
      - name: Pinned root action
        uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262
      - name: Pinned subpath action
        uses: org/repo/sub/action@0123456789abcdef0123456789abcdef01234567
      - name: Major tag
        uses: actions/checkout@v4
      - name: Semver tag
        uses: docker/login-action@v3.7.0
      - name: Branch ref
        uses: actions/setup-node@main
      - name: Short SHA
        uses: actions/setup-go@924ae3a
      - name: Docker ref
        uses: docker://alpine:3.20
`);
    expect(actionPinProblems("x.yml", workflow)).toEqual([
      'x.yml:unpinned_call: job uses "org/repo/.github/workflows/reusable.yml@v1" must be local ./.github/workflows/ or pinned by 40-hex SHA',
      'x.yml:build: step "Major tag" uses "actions/checkout@v4" must be pinned by 40-hex SHA',
      'x.yml:build: step "Semver tag" uses "docker/login-action@v3.7.0" must be pinned by 40-hex SHA',
      'x.yml:build: step "Branch ref" uses "actions/setup-node@main" must be pinned by 40-hex SHA',
      'x.yml:build: step "Short SHA" uses "actions/setup-go@924ae3a" must be pinned by 40-hex SHA',
      'x.yml:build: step "Docker ref" uses "docker://alpine:3.20" must be pinned by 40-hex SHA',
    ]);
  });
});

describe("every publishing job targets environment: release", () => {
  it("puts every job with write-all or any : write permission in environment: release", () => {
    expect(workflowFiles().flatMap(([name, workflow]) => releaseEnvironmentProblems(name, workflow))).toEqual([]);
  });

  it("refuses write-all and any : write permissions without environment: release and allows read-only jobs without an environment", () => {
    const workflow = fixture(`
on: workflow_dispatch
jobs:
  readonly:
    runs-on: ubuntu-24.04
    permissions:
      contents: read
  readonly_string:
    runs-on: ubuntu-24.04
    permissions: read-all
  ok_string:
    runs-on: ubuntu-24.04
    environment: release
    permissions:
      contents: read
      packages: write
  ok_write_all:
    runs-on: ubuntu-24.04
    environment: release
    permissions: write-all
  ok_object:
    runs-on: ubuntu-24.04
    environment:
      name: release
    permissions:
      id-token: write
  missing_packages:
    runs-on: ubuntu-24.04
    permissions:
      contents: read
      packages: write
  wrong_env_contents:
    runs-on: ubuntu-24.04
    environment: staging
    permissions:
      contents: write
  missing_oidc:
    runs-on: ubuntu-24.04
    permissions:
      id-token: write
  missing_write_all:
    runs-on: ubuntu-24.04
    permissions: write-all
  missing_other_write:
    runs-on: ubuntu-24.04
    permissions:
      attestations: write
`);
    expect(releaseEnvironmentProblems("x.yml", workflow)).toEqual([
      "x.yml:missing_packages: holds packages: write without environment: release",
      "x.yml:wrong_env_contents: holds contents: write without environment: release",
      "x.yml:missing_oidc: holds id-token: write without environment: release",
      "x.yml:missing_write_all: holds write-all without environment: release",
      "x.yml:missing_other_write: holds attestations: write without environment: release",
    ]);

    const workflowTopLevelWriteAll = fixture(`
on: workflow_dispatch
permissions: write-all
jobs:
  inherited_write_all:
    runs-on: ubuntu-24.04
`);
    expect(releaseEnvironmentProblems("top.yml", workflowTopLevelWriteAll)).toEqual([
      "top.yml:inherited_write_all: holds write-all without environment: release",
    ]);
  });
});

describe("only safe triggers are allowed", () => {
  it("has no workflow with an unsafe outsider trigger", () => {
    expect(workflowFiles().flatMap(([name, workflow]) => triggerTrustProblems(name, workflow))).toEqual([]);
  });

  it("refuses triggers that run with elevated context on an outsider's event", () => {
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
        triggerTrustProblems("x.yml", { on: { [trigger]: null }, jobs: { a: { "runs-on": "ubuntu-24.04" } } }),
        trigger,
      ).toEqual([`x.yml: trigger ${trigger} is refused`]);
      expect(triggerTrustProblems("x.yml", { on: [trigger], jobs: {} }), trigger).toEqual([
        `x.yml: trigger ${trigger} is refused`,
      ]);
      expect(triggerTrustProblems("x.yml", { on: trigger, jobs: {} }), trigger).toEqual([
        `x.yml: trigger ${trigger} is refused`,
      ]);
    }
    expect(
      triggerTrustProblems("guard-checks.yml", {
        on: { pull_request_target: { branches: ["main"] } },
        jobs: {
          bad_env: {
            "runs-on": "ubuntu-24.04",
            steps: [
              {
                uses: "actions/checkout@11d5960a326750d5838078e36cf38b85af677262",
                with: { ref: "${{ github.event.pull_request.head.sha }}", "persist-credentials": true },
              },
            ],
          },
          bad_if: {
            "runs-on": "ubuntu-24.04",
            environment: GUARD_CHECKS_ENVIRONMENT,
            if: "true",
          },
          bad_unset_env: {
            "runs-on": "ubuntu-24.04",
            environment:
              "${{ github.event.pull_request.head.repo.full_name != vars.TRUSTED_FORK_REPO && 'outsider-approval' || '' }}",
          },
        },
      }),
    ).toEqual([
      "guard-checks.yml:bad_env: pull_request_target job must use the outsider-approval environment expression",
      "guard-checks.yml:bad_env: pull_request_target checkout must not set ref",
      "guard-checks.yml:bad_env: pull_request_target checkout must set persist-credentials: false",
      "guard-checks.yml:bad_if: pull_request_target guard job must have no needs or if",
      "guard-checks.yml:bad_unset_env: pull_request_target job must use the outsider-approval environment expression",
    ]);
  });
});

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
    runs-on: ubuntu-24.04
  plain:
    needs: [release_on_main]
    if: github.event_name != 'workflow_dispatch'
    runs-on: ubuntu-24.04
  checked:
    needs: [release_on_main, other]
    if: \${{ !cancelled() && needs.release_on_main.result == 'success' && needs.other.result != 'failure' }}
    runs-on: ubuntu-24.04
  always:
    needs: [release_on_main]
    if: always()
    runs-on: ubuntu-24.04
  or_beside:
    needs: [release_on_main]
    if: \${{ always() && needs.release_on_main.result == 'success' || true }}
    runs-on: ubuntu-24.04
  nested:
    needs: [release_on_main]
    if: \${{ !cancelled() && (needs.release_on_main.result == 'success' || true) }}
    runs-on: ubuntu-24.04
  split:
    needs: [release_on_main]
    if: \${{ needs.release_on_main.result == 'success' }} && \${{ false }}
    runs-on: ubuntu-24.04
`);
    expect(gateProblems("x.yml", workflow)).toEqual([
      "x.yml:always: may run after release_on_main failed",
      "x.yml:or_beside: may run after release_on_main failed",
      "x.yml:nested: may run after release_on_main failed",
      "x.yml:split: its if is not one expression, so it is always true",
    ]);
  });
});

describe("no workflow interpolates ${{ }} inside a run: script", () => {
  it("passes every expression to run: scripts through env", () => {
    expect(workflowFiles().flatMap(([name, workflow]) => injectionProblems(name, workflow))).toEqual([]);
  });

  it("refuses any ${{ in run:, including non-input expressions", () => {
    const workflow = fixture(`
on: workflow_dispatch
jobs:
  build:
    runs-on: ubuntu-24.04
    steps:
      - name: Input expr
        run: TAG="\${{ github.event.inputs.tag }}"
      - name: Ref expr
        run: echo "\${{ github.ref_name }}"
      - name: Output expr
        run: echo "\${{ steps.meta.outputs.tags }}"
      - name: Safe
        env:
          INPUT_TAG: \${{ github.event.inputs.tag }}
        run: TAG="$INPUT_TAG"
`);
    expect(injectionProblems("x.yml", workflow)).toEqual([
      'x.yml:build: step "Input expr" interpolates a ${{ expression in run:',
      'x.yml:build: step "Ref expr" interpolates a ${{ expression in run:',
      'x.yml:build: step "Output expr" interpolates a ${{ expression in run:',
    ]);
  });
});

describe("every workflow defaults to read-only permissions and stays dormant while private", () => {
  it("declares top-level permissions: contents: read on every workflow", () => {
    expect(workflowFiles().flatMap(([name, workflow]) => defaultPermissionProblems(name, workflow))).toEqual([]);
  });

  it("refuses missing or write top-level permissions", () => {
    expect(defaultPermissionProblems("missing.yml", fixture("on: workflow_dispatch\njobs: {}"))).toEqual([
      "missing.yml: missing top-level permissions (must default to contents: read)",
    ]);
    expect(
      defaultPermissionProblems(
        "write.yml",
        fixture("on: workflow_dispatch\npermissions:\n  contents: read\n  packages: write\njobs: {}"),
      ),
    ).toEqual([
      'write.yml: top-level permissions {"contents":"read","packages":"write"} must be strictly { contents: "read" }',
    ]);
  });

  it("gates every automatic-trigger entry job with !github.event.repository.private", () => {
    expect(workflowFiles().flatMap(([name, workflow]) => privateRepoDormancyProblems(name, workflow))).toEqual([]);
  });

  it("refuses ungated automatic entry jobs and status overrides without an upstream == 'success', while allowing workflow_call-only workflows", () => {
    expect(
      privateRepoDormancyProblems(
        "ungated.yml",
        fixture("on:\n  push:\n    tags: ['v*']\njobs:\n  gate:\n    runs-on: ubuntu-24.04\n"),
      ),
    ).toEqual(["ungated.yml:gate: entry job must gate automatic runs on !github.event.repository.private"]);
    expect(
      privateRepoDormancyProblems(
        "reusable.yml",
        fixture("on:\n  workflow_call:\njobs:\n  gate:\n    runs-on: ubuntu-24.04\n"),
      ),
    ).toEqual([]);
    expect(
      privateRepoDormancyProblems(
        "bypass.yml",
        fixture(`
on:
  push:
    tags: ['v*']
jobs:
  gate:
    if: github.event_name == 'workflow_dispatch' || !github.event.repository.private
    runs-on: ubuntu-24.04
  ok_plain:
    needs: [gate]
    runs-on: ubuntu-24.04
  ok_not_cancelled:
    needs: [gate, other]
    if: \${{ !cancelled() && needs.gate.result == 'success' && (needs.other.result == 'skipped' || needs.other.result == 'success') }}
    runs-on: ubuntu-24.04
  ok_public_guard:
    needs: [gate]
    if: \${{ !cancelled() && (!github.event.repository.private || github.event_name == 'workflow_dispatch') }}
    runs-on: ubuntu-24.04
  bad_public_or_true:
    needs: [gate]
    if: \${{ !cancelled() && (!github.event.repository.private || true) }}
    runs-on: ubuntu-24.04
  bad_always:
    needs: [gate]
    if: always()
    runs-on: ubuntu-24.04
  bad_not_cancelled:
    needs: [gate]
    if: \${{ !cancelled() }}
    runs-on: ubuntu-24.04
  bad_or_beside:
    needs: [gate]
    if: \${{ !cancelled() || needs.gate.result == 'success' }}
    runs-on: ubuntu-24.04
  bad_nested:
    needs: [gate]
    if: \${{ always() && (needs.gate.result == 'success' || true) }}
    runs-on: ubuntu-24.04
`),
      ),
    ).toEqual([
      "bypass.yml:bad_public_or_true: status function in automatic-trigger workflow must require an upstream job result == 'success'",
      "bypass.yml:bad_always: status function in automatic-trigger workflow must require an upstream job result == 'success'",
      "bypass.yml:bad_not_cancelled: status function in automatic-trigger workflow must require an upstream job result == 'success'",
      "bypass.yml:bad_or_beside: status function in automatic-trigger workflow must require an upstream job result == 'success'",
      "bypass.yml:bad_nested: status function in automatic-trigger workflow must require an upstream job result == 'success'",
    ]);
  });
});

describe("no public workflow names UI_ASSETS_R2_* or bulk secrets", () => {
  it("has no R2 CDN key or bulk secret read in any workflow", () => {
    expect(secretExposureProblems(workflowFiles())).toEqual([]);
  });

  it("refuses UI_ASSETS_R2_* in any case, workflow-level env, toJSON(secrets), and computed secrets[]", () => {
    const key = "${{ secrets.UI_ASSETS_R2_ACCESS_KEY_ID }}";
    const files: Array<[string, Workflow]> = [
      [
        "x.yml",
        fixture(`
on: workflow_dispatch
jobs:
  r2_upper:
    runs-on: ubuntu-24.04
    steps:
      - env: { K: "${key}" }
        run: true
  r2_lower:
    runs-on: ubuntu-24.04
    env: { K: "\${{ secrets.ui_assets_r2_secret_access_key }}" }
  every_secret:
    runs-on: ubuntu-24.04
    steps:
      - env: { ALL: "\${{ toJSON(secrets) }}" }
        run: true
  computed_name:
    runs-on: ubuntu-24.04
    steps:
      - env: { K: "\${{ secrets[format('{0}_KEY', 'X')] }}" }
        run: true
  clean:
    runs-on: ubuntu-24.04
    steps:
      - env: { GH_TOKEN: "\${{ secrets.GITHUB_TOKEN }}" }
        run: true
`),
      ],
      ["top.yml", fixture(`on: workflow_dispatch\nenv: { K: "${key}" }\njobs: {}`)],
    ];
    expect(secretExposureProblems(files)).toEqual([
      "x.yml:r2_upper: names UI_ASSETS_R2_*",
      "x.yml:r2_lower: names UI_ASSETS_R2_*",
      "x.yml:every_secret: reads secrets in bulk",
      "x.yml:computed_name: reads secrets in bulk",
      "top.yml: its workflow-level env references private R2 or bulk secrets",
    ]);
  });
});

describe("the workflow and CI files have a code owner", () => {
  it("assigns @1p-dev/maintainers to the workflows, CI scripts, check-landing, and CI tests", () => {
    const raw = readFileSync(join(WORKFLOWS!, "../CODEOWNERS"), "utf8");
    expect(raw).not.toContain("/scripts/runners/");
    expect(raw).not.toContain("/ops/ci-runner/");
    expect(raw).not.toContain("A-1130-01");

    const owners = new Map(
      raw
        .split("\n")
        .filter((line) => line.trim() && !line.trimStart().startsWith("#"))
        .map((line) => line.trim().split(/\s+/))
        .map(([path, ...who]) => [path, who] as const),
    );
    // Every CODEOWNERS entry must name an org team, never a personal handle.
    for (const [path, who] of owners) {
      expect(who.length, path).toBeGreaterThan(0);
      for (const owner of who) {
        expect(owner, path).toMatch(/^@1p-dev\/[\w-]+$/);
      }
    }
    for (const path of [
      "/.github/",
      "/scripts/ci/",
      "/scripts/check-landing.sh",
      "/runtime/src/scripts/ci-workflow-runners.test.ts",
      "/runtime/src/scripts/ci-pr-check-public-workflow.test.ts",
      "/runtime/src/scripts/ci-workflow-files-parse.test.ts",
      "/platform-tests/unit/ci-*.test.ts",
    ]) {
      expect(owners.get(path), path).toEqual(["@1p-dev/maintainers"]);
    }
  });
});
