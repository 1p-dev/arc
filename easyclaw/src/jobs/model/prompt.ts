/**
 * The coordinator's first-turn and resume prompts.
 *
 * The protocol text is not in here. It lives in `assets/jobs/*.md` so the
 * wording is hand-editable, and this module interpolates the job's own context
 * into it. The bytes it returns are a contract: they are the first thing a
 * coordinator ever reads, and the stable prefix of them is what the prompt
 * cache keys on.
 *
 * The plugin used to inline these templates into its bundle through an esbuild
 * `__INLINE_PROMPTS__` define. The gateway ships prompt assets as files -- the
 * engram base prompt and the compaction instructions do the same -- so they are
 * read at load time and cached, with `dist/` preferred in a built runtime and
 * the source tree preferred when running from source. `assets/` is not in the
 * image, only `dist/` is, which is why `scripts/copy-job-prompt-assets.ts`
 * exists and runs in both build scripts.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildAgentSelectionBlock } from "../../agents/registry/profiles.js";
import { resolveOpenClawPackageRootSync } from "../../infra/openclaw-root.js";
import { truncateForModel } from "../../infra/truncate-for-model.js";
import { buildExecWrapper } from "../../orchestration/sandbox-constraints.js";
import type { Job, Run, Task, WorkspaceRef } from "../../orchestration/types.js";
import { resolveJobProjectScope } from "./project-scope.js";

const MODULE_PATH = path.normalize(fileURLToPath(import.meta.url));
const RUNNING_FROM_SOURCE = MODULE_PATH.includes(`${path.sep}src${path.sep}jobs${path.sep}`);

/** Where a prompt template sits, relative to the package root. */
export const JOB_PROMPT_ASSET_DIR = path.join("assets", "jobs");

export type JobPromptName = "coordinator-system" | "coordinator-resume";

function assetRelativePaths(name: JobPromptName): { source: string; dist: string } {
  const source = path.join(JOB_PROMPT_ASSET_DIR, `${name}.md`);
  return { source, dist: path.join("dist", source) };
}

/**
 * Read a template from a given package root. Exported so a test can drive both
 * shapes -- a source checkout and a built image -- without guessing which one
 * it is running in.
 *
 * The bytes are returned as they are on disk. Nothing is trimmed: these are
 * prompt bytes, and the compaction reader's `.trim()` would be a silent
 * one-character change to the stable prefix.
 */
export async function readJobPromptAssetFromRoot(
  packageRoot: string,
  name: JobPromptName,
  options: { preferDist?: boolean } = {},
): Promise<string> {
  const paths = assetRelativePaths(name);
  const order =
    options.preferDist === true ? [paths.dist, paths.source] : [paths.source, paths.dist];
  for (const relativePath of order) {
    try {
      return await fs.readFile(path.join(packageRoot, relativePath), "utf-8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        continue;
      }
      throw error;
    }
  }
  throw new Error(`job_prompt_asset_unavailable:${name}`);
}

const promptCache = new Map<string, string>();

/** Load a prompt template, caching on first read. */
async function loadPrompt(name: JobPromptName): Promise<string> {
  const cached = promptCache.get(name);
  if (cached !== undefined) {
    return cached;
  }

  const packageRoot = resolveOpenClawPackageRootSync({
    moduleUrl: import.meta.url,
    argv1: process.argv[1],
    cwd: process.cwd(),
  });
  if (!packageRoot) {
    throw new Error("job_prompt_asset_package_root_unavailable");
  }

  const content = await readJobPromptAssetFromRoot(packageRoot, name, {
    preferDist: !RUNNING_FROM_SOURCE,
  });
  promptCache.set(name, content);
  return content;
}

/** Test-only: drop the cached templates so a fixture can be re-read. */
export function resetJobPromptCacheForTests(): void {
  promptCache.clear();
}

/** Replace {{key}} placeholders with values from vars. */
function interpolate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (match, key) => vars[key] ?? match);
}

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

function formatWorkspaceLine(workspace: WorkspaceRef, index: number): string {
  const label = workspace.label?.trim() ? ` (${workspace.label.trim()})` : "";
  const wsId = workspace.workspaceId ? ` workspaceId="${workspace.workspaceId}"` : "";
  const basePath = workspace.path ? ` basePath="${workspace.path}"` : "";
  return `- [${index}] ${workspace.provider}:${workspace.uri}${label}${wsId}${basePath}${workspace.mountPath ? ` [mount: ${workspace.mountPath}]` : ""}`;
}

function formatWorkspaceList(workspaces: WorkspaceRef[]): string {
  return workspaces.map((workspace, index) => formatWorkspaceLine(workspace, index)).join("\n");
}

export function formatTaskWorkspaceRefs(task: Task, workspaces: WorkspaceRef[]): string {
  const indexes = task.workspaceIndexes?.length ? task.workspaceIndexes : [0];
  const lines = indexes
    .map((index) => {
      const workspace = workspaces[index];
      if (!workspace) {
        return `- [${index}] (invalid workspace index)`;
      }
      return formatWorkspaceLine(workspace, index);
    })
    .join("\n");
  return lines || "- [0] primary workspace";
}

function buildCoordinatorSandboxSection(job: Job): string {
  const sandbox = job.team.config.sandbox;
  if (!sandbox?.enabled) {
    return "";
  }

  const strategy = sandbox.strategy ?? "gateway";
  const execPrefix = buildExecWrapper(sandbox);
  const lines: string[] = [
    "",
    "## Sandbox Mode",
    "",
    "This job runs in **sandbox mode**. All task agents are restricted.",
    "",
  ];

  if (execPrefix) {
    lines.push(
      "When spawning task agents, include this instruction in the spawn prompt:",
      "",
      `> All shell commands must be prefixed with: \`${execPrefix}\``,
      `> Example: \`${execPrefix} ls /workspace\``,
      "",
    );
  }

  if (strategy === "gateway") {
    lines.push(
      "The gateway sandbox is active for all spawned sessions. Task agents run inside isolated containers.",
    );
    lines.push("");
  }

  const allowedPaths = sandbox.allowedPaths?.length
    ? sandbox.allowedPaths
    : job.workspaces.filter((w) => w.provider === "local").map((w) => w.uri);

  if (allowedPaths.length > 0) {
    lines.push("Task agents may ONLY access these filesystem paths:");
    for (const p of allowedPaths) {
      lines.push(`- \`${p}\``);
    }
    lines.push("");
  }

  if (sandbox.denyNetwork) {
    lines.push("Network access is **disabled** for task agents.");
    lines.push("");
  }

  if (sandbox.deniedCommands?.length) {
    lines.push(
      "Task agents must NOT run these commands: " +
        sandbox.deniedCommands.map((c) => `\`${c}\``).join(", "),
    );
    lines.push("");
  }

  lines.push(
    "Include the sandbox constraints in every spawn prompt so the task agent knows its boundaries.",
  );

  return lines.join("\n");
}

function formatMemberList(job: Job): string {
  if (job.team.members.length === 0) {
    return "(no team members assigned -- assign agents to tasks as needed)";
  }
  return job.team.members
    .map(
      (m) =>
        `- ${m.agentId} (${m.role})${m.capabilities?.length ? `: ${m.capabilities.join(", ")}` : ""}`,
    )
    .join("\n");
}

// ---------------------------------------------------------------------------
// Prompt builders
// ---------------------------------------------------------------------------

/**
 * Build the coordinator's first-turn prompt.
 *
 * Loads the coordinator protocol from easyclaw/assets/jobs/coordinator-system.md
 * and interpolates dynamic job/run context.
 */
export async function buildJobSystemPrompt(
  job: Job,
  run: Run,
  strategy: string,
  plan?: string | null,
): Promise<string> {
  const workspaceLines = formatWorkspaceList(job.workspaces);

  const systemTemplate = await loadPrompt("coordinator-system");
  const projectScope = resolveJobProjectScope(job.id);

  const systemPrompt = interpolate(systemTemplate, {
    jobTitle: job.title,
    agentSelectionBlock: projectScope.ok
      ? buildAgentSelectionBlock(projectScope.agentIds)
      : buildAgentSelectionBlock(new Set(), projectScope.message),
  });

  const sections: string[] = [
    systemPrompt,
    "",
    "## Job Objective",
    "",
    run.instruction,
    "",
    "## Current Run",
    "",
    `Run ID: ${run.id}`,
    `Instruction: ${run.instruction}`,
  ];

  if (run.plan) {
    sections.push(`Run plan:\n${run.plan}`);
  }

  if (plan?.trim()) {
    // Include the Status block and first ~600 chars of the plan for coordinator context
    const planLines = plan.split("\n");
    const statusAndPhases: string[] = [];
    let collecting = false;
    for (const line of planLines) {
      if (/^## (Status|Phases|Operator Decisions)\b/i.test(line)) {
        collecting = true;
      }
      if (collecting && /^## (Decisions|Risks|Phase Documents)\b/i.test(line)) {
        break;
      }
      if (collecting) {
        statusAndPhases.push(line);
      }
    }
    const excerpt = statusAndPhases.join("\n").trim();
    // Say that it was cut, and where the rest is. An ellipsis alone reads as the
    // end of a short plan, and a coordinator that believes it has the whole plan
    // will not go and read the file.
    const capped = truncateForModel(excerpt, 600, {
      what: "excerpt",
      howToGetTheRest:
        "`workspace_read_file` on `plan.md` in the workspace returns the whole plan.",
    });
    if (capped) {
      sections.push("", "## Living Plan (current)", "", capped);
      sections.push(
        "",
        "PLAN MANAGEMENT: After each task completes, check `plan.md` in the workspace (`workspace_read_file`). If the worker didn't update it, update it yourself. When the operator gives direction, record it in the Operator Decisions section.",
      );
    }
  }

  sections.push(
    "",
    `When creating tasks, use run ID: ${run.id}`,
    "",
    "## Workspaces",
    "",
    workspaceLines,
    "",
    "## Team",
    "",
    `Role: ${job.team.coordinator.role} (${job.team.coordinator.mode} mode)`,
    "",
    "Members:",
    formatMemberList(job),
    "",
    `Strategy: ${strategy}`,
  );

  if (job.team.config.requirePlanning) {
    sections.push(
      "",
      "## Operator Consultation Required",
      "",
      "The operator has requested to be involved in planning this job. Before creating tasks or spawning agents, consult them via `operator_ask(question, context, urgency)` to discuss scope, approach, and priorities. Wait for their input before proceeding.",
    );
  }

  if (job.team.config.planApproval) {
    sections.push(
      "",
      "## Plan Approval",
      "",
      "This job requires plan approval before tasks can be claimed.",
    );
  }

  if (job.team.config.sandbox?.enabled) {
    sections.push(buildCoordinatorSandboxSection(job));
  }

  sections.push("", `Job ID: ${job.id}`);

  return sections.join("\n");
}

/**
 * Build the coordinator's resume prompt.
 *
 * Loads the protocol from easyclaw/assets/jobs/coordinator-resume.md and
 * interpolates dynamic job context.
 */
export async function buildJobResumePrompt(
  job: Job,
  pendingTasks: Task[],
  previousSessionKey?: string,
  reason?: string,
): Promise<string> {
  const workspaceLines = formatWorkspaceList(job.workspaces);

  const resumeTemplate = await loadPrompt("coordinator-resume");
  const resumePrompt = interpolate(resumeTemplate, {
    jobTitle: job.title,
  });

  const taskLines = pendingTasks
    .map((t) => {
      const parts = [`- [${t.status}] "${t.title}" (ID: ${t.id}, Run: ${t.runId})`];
      // Clipped for the same reason `plan` below is: this prompt is injected
      // on EVERY resume, so a long pending board is re-persisted in the
      // transcript each time a coordinator wakes. 53 of these in one prod
      // thread averaged 4,047 characters. The coordinator keeps enough to
      // recognise the task and can fetch the rest on demand -- see the line
      // under "Pending Tasks" below.
      if (t.description) {
        parts.push(
          `  Description: ${truncateForModel(t.description, 200, { what: "description" })}`,
        );
      }
      if (t.plan) {
        parts.push(`  Approved plan: ${truncateForModel(t.plan, 200, { what: "plan" })}`);
      }
      if (t.dependsOn.length > 0) {
        parts.push(`  Depends on: ${t.dependsOn.join(", ")}`);
      }
      parts.push("  Workspaces:");
      parts.push(
        formatTaskWorkspaceRefs(t, job.workspaces)
          .split("\n")
          .map((line) => `  ${line}`)
          .join("\n"),
      );
      return parts.join("\n");
    })
    .join("\n");

  const sections: string[] = [`[Subagent Context] ${resumePrompt}`];

  // Why you're being resumed -- the orchestrator's reason. CRITICAL when the
  // resume carries an operator's answer to a pending-review question
  // (job_provide_input packs the answer into needsResumeReason): without
  // surfacing it here the coordinator resumes blind, sees no answer, and
  // re-escalates the same question (caught in e2e on invoice-chaser
  // 0e9b0a28). Also useful for stuck-task / stale-active resumes so the
  // coordinator knows what triggered the wake.
  if (reason && reason.trim() && reason !== "Unknown") {
    sections.push("", "## Why you're being resumed", "", reason.trim());
  }

  sections.push(
    "",
    "## Workspaces",
    "",
    workspaceLines,
    "",
    "## Team",
    "",
    `Role: ${job.team.coordinator.role} (${job.team.coordinator.mode} mode)`,
    "",
    "Members:",
    formatMemberList(job),
    "",
    "## Pending Tasks",
    "",
    taskLines || "No pending tasks.",
    "",
    // Only when there is something above to be clipped. On a board with no
    // pending tasks the sentence refers to nothing.
    ...(taskLines
      ? [
          "Descriptions above are clipped. `job_status({ jobId, taskId })` returns any one task in full.",
        ]
      : []),
    "Check `job_status` and `worker_list({ jobId, runId, includeTerminal: true })` before acting. Prefer resuming an existing worker session over spawning a replacement.",
  );

  if (previousSessionKey) {
    sections.push(
      "",
      "## Previous Session",
      "",
      `A previous coordinator session existed at: \`${previousSessionKey}\``,
      "Recover prior state from `job_status`, `worker_list({ jobId, runId, includeTerminal: true })`, and `plan.md`. Do not call `session_digest` automatically: it reads the full transcript and requires explicit operator confirmation.",
    );
  }

  if (job.team.config.sandbox?.enabled) {
    sections.push(buildCoordinatorSandboxSection(job));
  }

  sections.push("", `Job ID: ${job.id}`);

  return sections.join("\n");
}
