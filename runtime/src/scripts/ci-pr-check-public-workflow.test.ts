/**
 * Pins the GitHub-hosted public PR/main check (`.github/workflows/pr-check-public.yml`),
 * its README Checks badge (Q7), and the staged `arc-private` workflow copies under
 * `ops/ci-runner/arc-private-workflows/` (open-source plan step 5, T-1213, Mai N3).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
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
const ARC_PRIVATE_DIR = resolve(repoRoot, "ops/ci-runner/arc-private-workflows");
const ARC_PRIVATE_WORKFLOWS = join(ARC_PRIVATE_DIR, ".github/workflows");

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

describe.skipIf(!existsSync(ARC_PRIVATE_WORKFLOWS))(
  "staged arc-private workflows under ops/ci-runner/arc-private-workflows/",
  () => {
    const expectedFiles = [
      "battery.yml",
      "checks.yml",
      "gateway-build.yml",
      "models-publish.yml",
      "player-one-vault-build.yml",
      "release-on-main.yml",
      "search-indexer-build.yml",
      "ui-assets-backfill.yml",
      "ui-build.yml",
      "voice-bot-build.yml",
    ];

    it("stages all expected workflows, actionlint config, and Ops checklist README", () => {
      expect(existsSync(join(ARC_PRIVATE_DIR, ".github/actionlint.yaml"))).toBe(true);
      expect(existsSync(join(ARC_PRIVATE_DIR, "README.md"))).toBe(true);
      const actual = readdirSync(ARC_PRIVATE_WORKFLOWS)
        .filter((name) => /\.ya?ml$/.test(name))
        .toSorted();
      expect(actual).toEqual(expectedFiles);
    });

    it.each(expectedFiles)("%s parses cleanly, has no outsider triggers, and has no script injection", (name) => {
      const raw = readFileSync(join(ARC_PRIVATE_WORKFLOWS, name), "utf8");
      const doc = parseDocument(raw);
      expect(doc.errors, name).toEqual([]);
      const wf = parse(raw) as Workflow;
      const triggers = triggerNames(wf);
      expect(triggers.length, name).toBeGreaterThan(0);
      for (const trigger of triggers) {
        expect(["workflow_dispatch", "workflow_call"], `${name} trigger ${trigger}`).toContain(trigger);
      }
      for (const [id, job] of Object.entries(wf.jobs ?? {})) {
        for (const step of job.steps ?? []) {
          if (step.run) {
            expect(step.run, `${name}:${id}:${step.name ?? "(unnamed)"}`).not.toMatch(INJECTION_RE);
          }
        }
      }
    });

    it("checks out allowed source repos with persist-credentials:false in all arc-targeting workflows", () => {
      const releaseBuilds = new Set([
        "gateway-build.yml",
        "ui-build.yml",
        "voice-bot-build.yml",
        "search-indexer-build.yml",
        "player-one-vault-build.yml",
      ]);
      const arcCheckoutWorkflows = expectedFiles.filter(
        (name) => name !== "ui-assets-backfill.yml" && name !== "release-on-main.yml",
      );
      for (const name of arcCheckoutWorkflows) {
        const wf = parse(readFileSync(join(ARC_PRIVATE_WORKFLOWS, name), "utf8")) as Workflow;
        const checkouts = Object.entries(wf.jobs ?? {}).flatMap(([id, job]) =>
          (job.steps ?? []).filter((step) => step.uses?.startsWith("actions/checkout@")).map((step) => ({ id, step })),
        );
        expect(checkouts.length, name).toBeGreaterThan(0);
        for (const { id, step } of checkouts) {
          // ui-assets-cdn checks out arc-private itself for scripts/ci/ui-assets-to-cdn.sh.
          if (name === "ui-build.yml" && id === "ui-assets-cdn") {
            expect(step.with?.["persist-credentials"], `${name}:${id}`).toBe(false);
            continue;
          }
          if (name === "player-one-vault-build.yml") {
            expect(step.with?.repository, `${name}:${id}`).toBe("${{ steps.verify_ref.outputs.source_repo }}");
          } else if (releaseBuilds.has(name)) {
            expect(step.with?.repository, `${name}:${id}`).toBe("${{ needs.release_on_main.outputs.source_repo }}");
          } else {
            expect(step.with?.repository, `${name}:${id}`).toBe("${{ vars.ARC_REPO || '1p-dev/arc' }}");
          }
          expect(step.with?.["persist-credentials"], `${name}:${id}`).toBe(false);
        }
      }
    });

    it("verifies refs/tags inline in release-on-main.yml against allowlisted source_repo without untrusted checkout (N3 P2 + Ops fallback)", () => {
      const raw = readFileSync(join(ARC_PRIVATE_WORKFLOWS, "release-on-main.yml"), "utf8");
      const wf = parse(raw) as Workflow;
      const checkouts = Object.values(wf.jobs ?? {}).flatMap((job) =>
        (job.steps ?? []).filter((step) => step.uses?.startsWith("actions/checkout@")),
      );
      expect(checkouts).toEqual([]);
      const callInputs = (wf.on as { workflow_call?: { inputs?: Record<string, Record<string, unknown>> } })
        ?.workflow_call?.inputs;
      expect(callInputs?.source_repo?.default).toBe("1p-dev/arc");
      const callOutputs = (wf.on as { workflow_call?: { outputs?: Record<string, unknown> } })?.workflow_call?.outputs;
      expect(callOutputs?.sha).toBeDefined();
      expect(callOutputs?.source_repo).toBeDefined();
      expect(raw).not.toContain("scripts/ci/release-on-main.sh");
      expect(raw).toContain("1p-dev/arc|1p-dev/arc-private-archive");
      expect(raw).toContain("pull/*|refs/pull/*");
      expect(raw).toContain("refs/tags/${TAG_NAME}:refs/tags/${TAG_NAME}");
      expect(raw).toContain("merge-base --is-ancestor");
      expect(raw).toContain('echo "sha=${RESOLVED}" >> "$GITHUB_OUTPUT"');
      expect(raw).toContain('echo "source_repo=${SOURCE_REPO}" >> "$GITHUB_OUTPUT"');
    });

    it("supports source_repo (1p-dev/arc or 1p-dev/arc-private-archive) and ref fallback on all staged release workflows (Ops cut fallback)", () => {
      const releaseWorkflows = [
        "gateway-build.yml",
        "ui-build.yml",
        "voice-bot-build.yml",
        "search-indexer-build.yml",
        "player-one-vault-build.yml",
      ];
      for (const name of releaseWorkflows) {
        const wf = parse(readFileSync(join(ARC_PRIVATE_WORKFLOWS, name), "utf8")) as Workflow;
        const on = wf.on as {
          workflow_dispatch?: { inputs?: Record<string, Record<string, unknown>> };
          workflow_call?: { inputs?: Record<string, Record<string, unknown>> };
        };
        expect(on.workflow_dispatch?.inputs?.source_repo, `${name} dispatch source_repo`).toMatchObject({
          type: "choice",
          default: "1p-dev/arc",
          options: ["1p-dev/arc", "1p-dev/arc-private-archive"],
        });
        expect(on.workflow_dispatch?.inputs?.ref, `${name} dispatch ref`).toBeDefined();
        expect(on.workflow_call?.inputs?.source_repo?.default, `${name} call source_repo`).toBe("1p-dev/arc");
      }

      for (const name of ["gateway-build.yml", "ui-build.yml", "voice-bot-build.yml", "search-indexer-build.yml"]) {
        const wf = parse(readFileSync(join(ARC_PRIVATE_WORKFLOWS, name), "utf8")) as Workflow;
        const gateWith = (wf.jobs?.release_on_main as { with?: Record<string, unknown> } | undefined)?.with;
        expect(gateWith?.source_repo, name).toBe("${{ inputs.source_repo || '1p-dev/arc' }}");
        const buildCheckout = (wf.jobs?.["build-and-push"]?.steps ?? []).find((step) =>
          step.uses?.startsWith("actions/checkout@"),
        );
        expect(buildCheckout?.with?.repository, name).toBe("${{ needs.release_on_main.outputs.source_repo }}");
        expect(buildCheckout?.with?.ref, name).toBe("${{ needs.release_on_main.outputs.sha }}");
        expect(buildCheckout?.with?.token, name).toBe(
          "${{ needs.release_on_main.outputs.source_repo == '1p-dev/arc-private-archive' && secrets.ARC_ARCHIVE_READ_TOKEN || github.token }}",
        );
      }

      const gatewayWf = parse(readFileSync(join(ARC_PRIVATE_WORKFLOWS, "gateway-build.yml"), "utf8")) as Workflow;
      const vaultCallWith = (gatewayWf.jobs?.player_one_vault as { with?: Record<string, unknown> } | undefined)?.with;
      expect(vaultCallWith?.source_repo).toBe("${{ needs.release_on_main.outputs.source_repo }}");
      expect(vaultCallWith?.ref).toBe("${{ needs.release_on_main.outputs.sha }}");

      const vaultRaw = readFileSync(join(ARC_PRIVATE_WORKFLOWS, "player-one-vault-build.yml"), "utf8");
      const vaultWf = parse(vaultRaw) as Workflow;
      expect(vaultRaw).toContain("1p-dev/arc|1p-dev/arc-private-archive");
      const vaultCheckout = (vaultWf.jobs?.build_and_publish?.steps ?? []).find((step) =>
        step.uses?.startsWith("actions/checkout@"),
      );
      expect(vaultCheckout?.with?.repository).toBe("${{ steps.verify_ref.outputs.source_repo }}");
      expect(vaultCheckout?.with?.ref).toBe("${{ steps.verify_ref.outputs.sha }}");
      expect(vaultCheckout?.with?.token).toBe(
        "${{ steps.verify_ref.outputs.source_repo == '1p-dev/arc-private-archive' && secrets.ARC_ARCHIVE_READ_TOKEN || github.token }}",
      );
    });

    it("pins every staged build, checks, battery, vault, and models-publish checkout to a verified ref (N3 P2)", () => {
      for (const name of ["gateway-build.yml", "ui-build.yml", "voice-bot-build.yml", "search-indexer-build.yml"]) {
        const wf = parse(readFileSync(join(ARC_PRIVATE_WORKFLOWS, name), "utf8")) as Workflow;
        const buildCheckouts = (wf.jobs?.["build-and-push"]?.steps ?? []).filter((step) =>
          step.uses?.startsWith("actions/checkout@"),
        );
        expect(buildCheckouts.length, name).toBe(1);
        expect(buildCheckouts[0]?.with?.ref, name).toBe("${{ needs.release_on_main.outputs.sha }}");
      }

      const modelsWf = parse(readFileSync(join(ARC_PRIVATE_WORKFLOWS, "models-publish.yml"), "utf8")) as Workflow;
      const modelsInputs = (modelsWf.on as { workflow_dispatch?: { inputs?: Record<string, unknown> } })
        ?.workflow_dispatch?.inputs;
      expect(modelsInputs?.ref).toBeUndefined();
      const modelsCheckout = (modelsWf.jobs?.publish?.steps ?? []).find((step) =>
        step.uses?.startsWith("actions/checkout@"),
      );
      expect(modelsCheckout?.with?.ref).toBe("main");

      for (const name of ["checks.yml", "battery.yml"]) {
        const wf = parse(readFileSync(join(ARC_PRIVATE_WORKFLOWS, name), "utf8")) as Workflow;
        expect(wf.jobs?.verify_ref?.uses, name).toBe("./.github/workflows/release-on-main.yml");
        for (const [id, job] of Object.entries(wf.jobs ?? {})) {
          for (const step of job.steps ?? []) {
            if (step.uses?.startsWith("actions/checkout@")) {
              const ref = typeof step.with?.ref === "string" ? step.with.ref : "";
              expect(ref, `${name}:${id}`).not.toContain("inputs.ref");
            }
          }
        }
      }
    });

    it("keeps every published container image at ghcr.io/1p-dev/1p/* (Mai N3)", () => {
      const imageMap: Record<string, string> = {
        "gateway-build.yml": "1p-dev/1p/gateway",
        "ui-build.yml": "1p-dev/1p/ui",
        "voice-bot-build.yml": "1p-dev/1p/voice-bot",
        "search-indexer-build.yml": "1p-dev/1p/search-indexer",
        "player-one-vault-build.yml": "1p-dev/1p/vault-bin",
        "ui-assets-backfill.yml": "1p-dev/1p/ui",
      };
      for (const [name, image] of Object.entries(imageMap)) {
        const wf = parse(readFileSync(join(ARC_PRIVATE_WORKFLOWS, name), "utf8")) as Workflow;
        expect(wf.env?.REGISTRY, name).toBe("ghcr.io");
        expect(wf.env?.IMAGE_NAME, name).toBe(image);
      }
    });

    it("clears BATTERY_WORKFLOW_SHA in arc-private battery.yml so cross-repo commits do not force-all", () => {
      const raw = readFileSync(join(ARC_PRIVATE_WORKFLOWS, "battery.yml"), "utf8");
      expect(raw).not.toContain("BATTERY_WORKFLOW_SHA: ${{ github.workflow_sha }}");
      expect(raw).toContain("BATTERY_WORKFLOW_SHA: ''");
    });
  },
);
