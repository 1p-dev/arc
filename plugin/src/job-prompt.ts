import type { Job, Run, Task, WorkspaceRef } from "./types.js";
import { buildExecWrapper } from "./sandbox.js";

function formatWorkspaceLine(workspace: WorkspaceRef, index: number): string {
  const label = workspace.label?.trim() ? ` (${workspace.label.trim()})` : "";
  return `- [${index}] ${workspace.provider}:${workspace.uri}${label}${workspace.mountPath ? ` [mount: ${workspace.mountPath}]` : ""}`;
}

function formatWorkspaceList(workspaces: WorkspaceRef[]): string {
  return workspaces.map((workspace, index) => formatWorkspaceLine(workspace, index)).join("\n");
}

export function formatTaskWorkspaceRefs(task: Task, workspaces: WorkspaceRef[]): string {
  const indexes = task.workspaceIndexes?.length ? task.workspaceIndexes : [0];
  const lines = indexes
    .map((index) => {
      const workspace = workspaces[index];
      if (!workspace) return `- [${index}] (invalid workspace index)`;
      return formatWorkspaceLine(workspace, index);
    })
    .join("\n");
  return lines || "- [0] primary workspace";
}

function buildCoordinatorSandboxSection(job: Job): string {
  const sandbox = job.team.config.sandbox;
  if (!sandbox?.enabled) return "";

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
    lines.push("The gateway sandbox is active for all spawned sessions. Task agents run inside isolated containers.");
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
    lines.push("Task agents must NOT run these commands: " + sandbox.deniedCommands.map((c) => `\`${c}\``).join(", "));
    lines.push("");
  }

  lines.push("Include the sandbox constraints in every spawn prompt so the task agent knows its boundaries.");

  return lines.join("\n");
}

function formatMemberList(job: Job): string {
  if (job.team.members.length === 0) {
    return "(no team members assigned -- assign agents to tasks as needed)";
  }
  return job.team.members
    .map((m) => `- ${m.agentId} (${m.role})${m.capabilities?.length ? `: ${m.capabilities.join(", ")}` : ""}`)
    .join("\n");
}

/**
 * Build the coordinator's first-turn prompt.
 *
 * Contains only dynamic, job-specific context. The static delegation
 * protocol lives in the job-coordinator skill (SKILL.md).
 */
export function buildJobSystemPrompt(job: Job, run: Run, strategy: string): string {
  const workspaceLines = formatWorkspaceList(job.workspaces);

  const sections: string[] = [
    `You are coordinating job: "${job.title}"`,
    "",
    `Invoke the **job-coordinator** skill for your full delegation protocol.`,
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
 * Build the planning session's first-turn prompt.
 *
 * Dynamic context only -- the planning protocol lives in the
 * job-planner skill (SKILL.md).
 */
export function buildJobPlanningPrompt(job: Job): string {
  const workspaceLines = formatWorkspaceList(job.workspaces);

  return `You are planning job: "${job.title}".

Invoke the **job-planner** skill for the full planning protocol.

## Job Objective

${job.description}

## Workspaces

${workspaceLines}

## Team

${formatMemberList(job)}

Job ID: ${job.id}`;
}

/**
 * Build the coordinator's resume prompt.
 *
 * Dynamic context (pending tasks, workspaces, team) plus a pointer
 * to the coordinator skill for the delegation protocol.
 */
export function buildJobResumePrompt(job: Job, pendingTasks: Task[]): string {
  const workspaceLines = formatWorkspaceList(job.workspaces);

  const taskLines = pendingTasks
    .map((t) => {
      const parts = [`- [${t.status}] "${t.title}" (ID: ${t.id}, Run: ${t.runId})`];
      if (t.description) parts.push(`  Description: ${t.description}`);
      if (t.plan) parts.push(`  Approved plan: ${t.plan.slice(0, 200)}${t.plan.length > 200 ? "..." : ""}`);
      if (t.dependsOn.length > 0) parts.push(`  Depends on: ${t.dependsOn.join(", ")}`);
      parts.push("  Workspaces:");
      parts.push(formatTaskWorkspaceRefs(t, job.workspaces).split("\n").map((line) => `  ${line}`).join("\n"));
      return parts.join("\n");
    })
    .join("\n");

  const sections: string[] = [
    `You are resuming coordination of job: "${job.title}". Tasks need to be picked up.`,
    "",
    `Invoke the **job-coordinator** skill for the full delegation protocol.`,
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
    "Check `job_status` first to see the full picture before acting.",
  ];

  if (job.team.config.sandbox?.enabled) {
    sections.push(buildCoordinatorSandboxSection(job));
  }

  sections.push("", `Job ID: ${job.id}`);

  return sections.join("\n");
}
