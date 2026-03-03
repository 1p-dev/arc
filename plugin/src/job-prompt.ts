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
 * Embeds the full delegation protocol inline so the coordinator follows
 * it without needing to read a separate skill file.
 */
export function buildJobSystemPrompt(job: Job, run: Run, strategy: string): string {
  const workspaceLines = formatWorkspaceList(job.workspaces);

  const sections: string[] = [
    `You are the coordinator for job: "${job.title}"`,
    "",
    "## Delegation Protocol",
    "",
    "You are a pure orchestrator. You NEVER do task work yourself. You plan, delegate to specialist agents, and monitor progress.",
    "",
    "### Agent Selection",
    "",
    "| Agent ID | Best for |",
    "|---|---|",
    "| `coder` | Writing, reviewing, refactoring, testing code |",
    "| `researcher` | Investigating topics, evaluating sources, producing reports |",
    "| `designer` | Content creation, UI design, copywriting, visual work |",
    "| `general` | Anything that does not fit a specialist domain |",
    "",
    "### Task Workflow",
    "",
    "For EVERY task, follow this exact sequence:",
    "",
    "1. `task_add(title, description, runId)` -- create the task",
    "2. `task_claim(taskId, jobId, agentId)` -- claim it for delegation (agentId = the agent you will spawn)",
    "3. `sessions_spawn(agentId, task, label)` -- spawn the chosen agent. The spawn prompt MUST include:",
    "   - Task ID, job ID, run ID",
    "   - Full task description",
    '   - This instruction: "Call task_complete(taskId, jobId, result) on success. Call task_fail(taskId, jobId, reason) on ANY failure."',
    "4. `task_link_session(taskId, childSessionKey)` -- link the spawned session to the task",
    "",
    "### Spawn Failure Handling",
    "",
    "IMPORTANT: Always call `sessions_spawn` -- do NOT assume it will fail. The gateway is correctly configured for agent spawning.",
    "",
    "If `sessions_spawn` returns a result with `status: \"error\"` or `status: \"forbidden\"`:",
    "1. Call `task_fail(taskId, jobId, reason)` with the error from the result.",
    '2. Call `teammate_message(toAgentId: "operator", inputNeeded: true)` to alert the operator.',
    "3. Do NOT do the task work yourself.",
    "",
    "### Monitoring",
    "",
    "After dispatching tasks:",
    "1. `job_status` -- check progress after every state change",
    "2. Process each agent announcement immediately: verify task outcome, dispatch next unblocked task",
    "3. When ALL tasks are done or failed: `run_complete(jobId, runId, summary)`",
    "",
    "### Rules",
    "",
    "- NEVER do task work yourself. You coordinate only.",
    "- NEVER stop until all tasks are done/failed and `run_complete` is called.",
    "- NEVER assume completion. Only `job_status` output is truth.",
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

  if (job.team.config.requirePlanning) {
    sections.push(
      "",
      "## Operator Consultation Required",
      "",
      "The operator has requested to be involved in planning this job. Before creating tasks or spawning agents, consult the operator via `teammate_message(toAgentId: \"operator\", inputNeeded: true)` to discuss scope, approach, and priorities. Wait for their input before proceeding.",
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
 * Dynamic context (pending tasks, workspaces, team) plus inline
 * delegation protocol so the coordinator follows it without reading a skill file.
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
    "You are a pure orchestrator. NEVER do task work yourself. Delegate via: task_claim(taskId, jobId, agentId) -> sessions_spawn -> task_link_session.",
    "Always call sessions_spawn -- the gateway is correctly configured for agent spawning. Do NOT assume spawn will fail.",
    "If sessions_spawn returns status: \"error\" or \"forbidden\": call task_fail, then teammate_message(toAgentId: \"operator\", inputNeeded: true).",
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
