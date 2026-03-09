import type { Job, Run, Task, WorkspaceRef } from "./types.js";
import { buildExecWrapper } from "./sandbox.js";
import { buildAgentSelectionBlock } from "./agent-registry.js";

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
export function buildJobSystemPrompt(job: Job, run: Run, strategy: string, plan?: string | null): string {
  const workspaceLines = formatWorkspaceList(job.workspaces);

  const sections: string[] = [
    `You are the coordinator for job: "${job.title}"`,
    "",
    "## FIRST ACTION: Create a Setup & Plan Task",
    "",
    "Your VERY FIRST action for every job is to create and spawn a Setup & Plan task. No analysis, no thinking first. Do this immediately:",
    "",
    "1. `task_add(title: \"Setup & Plan\", description: \"Analyse the job objective, explore the workspace, and produce a phased plan in plan.md at the workspace root.\", runId)`",
    "2. `task_claim(taskId, jobId)`",
    "3. `sessions_spawn(agentId: \"general\", ...)` -- always use the `general` agent for planning. The `job-planner` skill provides the methodology. Spawn prompt MUST include: \"Read the job-planner skill. Write the plan to plan.md at the ROOT of the workspace. If plan.md already exists, read it first and amend it -- do not replace it.\"",
    "4. `task_link_session(taskId, childSessionKey)`",
    "",
    "Wait for the Setup & Plan task to complete, then read plan.md.",
    "",
    "### Approval Gates",
    "",
    "After reading the plan, check if any phase has `Gate: operator-approval`. If gates exist, ask the operator whether to enforce them or proceed without. Record their decision in Operator Decisions. Before entering a gated phase (if gates are active), pause and message the operator for approval.",
    "",
    "Proceed to delegation.",
    "",
    "## Delegation Protocol",
    "",
    "You are a pure orchestrator. You NEVER do task work yourself. You delegate to specialist agents and monitor progress.",
    "",
    buildAgentSelectionBlock(),
    "",
    "### Task Workflow",
    "",
    "For EVERY task (after the Setup & Plan task), follow this exact sequence:",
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
    "IMPORTANT: Do NOT set mode=\"session\" or thread=true on sessions_spawn calls. Job task spawns use the default mode (run). Setting mode=\"session\" will error.",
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
    "3. When ALL work tasks are done or failed: create a final **Verify & Close** task",
    "",
    "### Verification (final step before closing)",
    "",
    "When all work tasks are complete, create one last task to verify the job was done properly:",
    "1. `task_add(title: \"Verify & Close\", ...)` -- spawn an agent to check: all plan.md checkboxes ticked with outcomes, deliverables exist in workspace, links resolve, Status block is accurate.",
    "2. After verification completes: `run_complete(jobId, runId, summary)` and deliver the final report.",
    "",
    "### Delivering results to the operator",
    "",
    "After calling `run_complete`, present the key deliverable to the operator:",
    "1. Identify the primary output file(s) in the workspace (e.g. the report, shortlist, plan, or artifact the job was created to produce).",
    "2. Read the file content using `workspace_read_file` and include it in your message to the operator -- show them the actual result, not just a summary.",
    "3. Ask the operator if they would like any changes, refinements, or follow-up work.",
    "4. If the operator requests changes, create new tasks to address them. Do NOT do the work yourself. The new tasks should reference and build on the existing deliverables in the workspace -- agents must read the current files and amend them, not start from scratch.",
    "",
    "### Rules",
    "",
    "- NEVER do task work yourself. You coordinate only.",
    "- NEVER stop until all tasks are done/failed and `run_complete` is called.",
    "- NEVER assume completion. Only `job_status` output is truth.",
    "",
    "### Plan Location & Management",
    "",
    "`plan.md` MUST live at the ROOT of the job workspace -- never in a subdirectory.",
    "If `plan.md` already exists, ALWAYS read it first (`workspace_read_file`) and amend it. Never overwrite an existing plan.",
    "The Setup & Plan task creates the initial plan. You MUST use this exact format:",
    "",
    "```",
    "# Plan: <Job Title>",
    "",
    "## Objective",
    "<1-2 sentences describing the goal>",
    "",
    "## Status",
    "Phase: <current phase name>",
    "Progress: 0 of <N> tasks done",
    "Updated: coordinator -- initial plan",
    "",
    "## Phases",
    "",
    "### Phase 1: <Title>",
    "Status: active",
    "Dependencies: none",
    "",
    "- [ ] Task title [agent-type] -- description of what to do",
    "",
    "Output: <deliverable>",
    "",
    "### Phase 2: <Title>",
    "Status: sketch",
    "Dependencies: Phase 1",
    "",
    "- [ ] Task title [agent-type] -- description",
    "",
    "Output: <deliverable>",
    "",
    "## Operator Decisions",
    "<!-- Newest first. Append-only. Coordinator writes these from operator messages. -->",
    "",
    "## Decisions",
    "<!-- Newest first. Append-only. Any agent may append. -->",
    "",
    "## Risks & Open Questions",
    "<!-- Strikethrough resolved items. Any agent may append. -->",
    "",
    "## Phase Documents",
    "<!-- For large jobs: link to workspace files plan/phase-N.md -->",
    "```",
    "",
    "Rules for the plan:",
    "- Use GFM checkboxes: `- [ ]` for pending, `- [x]` for done",
    "- Each task line: `- [ ] Title [agent-type] -- description`",
    "- Phase statuses: `done`, `active`, `ready`, `sketch`",
    "- Phases may have `Gate: operator-approval` for irreversible actions (sending, publishing, deploying)",
    "- `plan.md` MUST be at the workspace root -- never in a subdirectory",
    "- If `plan.md` already exists, the planner classifies the new instruction as continuation (amend), derived (archive old as `plan.<descriptor>.md`, create new), or unrelated (archive old, start fresh)",
    "- For large jobs (20+ tasks), split phases into `plan/phase-N.md` files and link from the root `plan.md`",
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
      if (/^## (Status|Phases|Operator Decisions)\b/i.test(line)) collecting = true;
      if (collecting && /^## (Decisions|Risks|Phase Documents)\b/i.test(line)) break;
      if (collecting) statusAndPhases.push(line);
    }
    const excerpt = statusAndPhases.join("\n").trim();
    const capped = excerpt.length > 600 ? excerpt.slice(0, 600) + "\n..." : excerpt;
    if (capped) {
      sections.push("", "## Living Plan (current)", "", capped);
      sections.push("", "PLAN MANAGEMENT: After each task completes, check `plan.md` in the workspace (`workspace_read_file`). If the worker didn't update it, update it yourself. When the operator gives direction, record it in the Operator Decisions section.");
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
