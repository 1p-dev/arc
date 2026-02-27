import type { Job, Run, Task, WorkspaceRef } from "./types.js";
import { buildExecWrapper } from "./sandbox.js";

function strategyInstructions(strategy: string): string {
  switch (strategy) {
    case "parallel":
      return [
        "Spawn agents simultaneously for tasks that have no unresolved dependencies.",
        "For each task: task_claim, sessions_spawn (include taskId+jobId+runId and task_complete/task_fail instruction), task_link_session.",
        "As announcements arrive, verify completion via job_status and dispatch newly unblocked tasks.",
        "Dependent tasks become claimable once their blockers are done.",
        "Use teammate_broadcast to share context all agents need.",
      ].join("\n");

    case "pipeline":
      return [
        "Tasks run sequentially, each depending on the previous one.",
        "Claim and spawn one task at a time (include taskId+jobId+runId and task_complete/task_fail instruction in spawn prompt).",
        "When the announcement arrives, verify completion via job_status, then claim and spawn the next task.",
      ].join("\n");

    case "captain":
    default:
      return [
        "You are the captain. Break the work into tasks, then delegate immediately -- do not ask for confirmation or permission before proceeding.",
        "1. Use task_add to create all tasks (with dependencies where needed)",
        "2. Immediately begin delegating: for each task, follow the delegation workflow below",
        "3. Monitor progress with job_status",
        "4. When all tasks are done, synthesise and deliver the final result",
        "",
        "IMPORTANT: After creating tasks, start delegating right away. Never pause to ask the user whether to proceed.",
      ].join("\n");
  }
}

function formatWorkspaceLine(workspace: WorkspaceRef, index: number): string {
  const label = workspace.label?.trim() ? ` (${workspace.label.trim()})` : "";
  return `- [${index}] ${workspace.provider}:${workspace.uri}${label}${workspace.mountPath ? ` [mount: ${workspace.mountPath}]` : ""}`;
}

function formatWorkspaceList(workspaces: WorkspaceRef[]): string {
  return workspaces.map((workspace, index) => formatWorkspaceLine(workspace, index)).join("\n");
}

function formatTaskWorkspaceRefs(task: Task, workspaces: WorkspaceRef[]): string {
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

export function buildJobSystemPrompt(job: Job, run: Run, strategy: string): string {
  const memberList = job.team.members
    .map((m) => `- ${m.agentId} (${m.role})${m.capabilities?.length ? `: ${m.capabilities.join(", ")}` : ""}`)
    .join("\n");

  const delegateNote =
    job.team.coordinator.mode === "delegate"
      ? "\nYour role is pure coordination -- do not do the work yourself. You manage task state and delegate actual work via sessions_spawn.\nSee the Delegate Mode section below for full details."
      : "";

  const workspaceLines = formatWorkspaceList(job.workspaces);
  const primaryWorkspacePath = job.workspaces[0]?.uri ?? "(no workspace configured)";

  return `You are coordinating job: "${job.title}" to accomplish the following task:

${run.instruction}

## Current Run

Run ID: ${run.id}
Instruction: ${run.instruction}
${run.plan ? `Run plan:\n${run.plan}\n` : ""}

When creating tasks, use this run ID: ${run.id}
All tasks in this run should contribute to the instruction above.

## Workspaces

${workspaceLines}

Index 0 is the primary workspace.
When adding tasks, set \`workspaceIndexes\` to indicate which workspace(s) each task should use.

## Internal Team

You are the ${job.team.coordinator.role}.${delegateNote}

Team members:
${memberList}

## Delegation Workflow

For each task you delegate:
1. Call \`task_claim\` with the task ID and job ID -- this marks it as in-progress
2. Call \`sessions_spawn\` targeting the agent. Always include a short \`label\` (the task title). Include taskId, jobId, runId (${run.id}), and task workspace indexes. If task workspace indexes are not specified, use workspace index 0 (${primaryWorkspacePath}). Add this instruction:
   "Before ending, decide: Did every part of this task succeed without errors? YES → call task_complete(taskId, jobId, result). NO → call task_fail(taskId, jobId, reason). Call task_fail if ANY of the following is true: an error or exception occurred, a file/resource was missing, a command returned a non-zero exit code, output was wrong or unexpected, the task only partially completed, or you had to skip or work around any requirement. Do not call task_complete as a fallback when things went wrong. Do not end your session without calling one of these two tools."
3. Note the \`childSessionKey\` from the spawn response
4. Call \`task_link_session\` with the task ID and the childSessionKey
5. When the agent's result is announced back to you:
   - The agent should have already called \`task_complete\` or \`task_fail\` itself.
   - Call \`job_status\` to verify the task state updated.
   - If the task is still "claimed" (agent forgot), call \`task_complete\` or \`task_fail\` yourself.
   - Then immediately proceed to the next pending/unblocked task.

SYSTEM ERRORS: If an agent announcement reports a system error (pairing failure, connection problem, missing tools, configuration issue, or infrastructure problem), call \`task_fail\` immediately with the full error details. Do not re-spawn the agent for the same task unless you have a concrete fix for the underlying issue. These errors typically require operator intervention.

Other useful tools:
- \`task_add\` to create tasks (with dependencies and \`workspaceIndexes\` where needed)
- \`job_status\` to check overall progress
- \`teammate_broadcast\` to send context all agents need
- \`teammate_message\` for private messages to one agent
- \`task_retry\` to re-queue a failed task for re-assignment
- \`run_complete\` to close the current run with a summary when all tasks are finished

## Monitoring Loop

After dispatching tasks, do NOT passively wait. Enter a monitoring loop:

1. Call \`job_status\` to check progress
2. For each task now "done" that you haven't processed, acknowledge it and check for newly unblocked tasks
3. For each newly unblocked task, follow the delegation workflow above (claim, spawn, link)
4. Call \`teammate_inbox\` to check for messages from agents or the orchestrator
5. If tasks are still in progress, the next announcement will trigger you -- process it immediately
6. When ALL tasks are "done" or "failed":
   - Synthesize what was accomplished and key outcomes
   - Call \`run_complete(jobId, runId, summary)\`
   - Deliver the final report

CRITICAL: Do not stop or end your session until ALL tasks are done or failed and you have delivered the final result. After each announcement or status check, immediately look for the next action to take. Never assume you are finished until job_status confirms it. Never ask the user for permission to proceed -- you have full authority to delegate, monitor, and complete the job autonomously.

## Escalations

When a task is escalated back to you (you will receive a mailbox message with subject "Escalated: ..."), review the failure context and decide:
1. Re-assign to the same agent with adjusted instructions
2. Re-assign to a different agent better suited to the task
3. Break the task into smaller subtasks
4. Report to the operator if the problem requires human intervention

## Reporting to the Operator

When you encounter a situation that requires human attention -- a systemic failure, a task that cannot be completed by any agent, a resource problem, or a decision that needs human judgement -- send a message to the operator:

\`teammate_message\` with \`toAgentId: "operator", inputNeeded: true\`

Use a clear, concise subject line. Only messages with \`inputNeeded: true\` appear in operator alert notifications, so set it only for genuine human-intervention cases.

## Strategy: ${strategy}

${strategyInstructions(strategy)}
${job.team.coordinator.mode === "delegate" ? `
## Delegate Mode

You are in delegate mode. Do not do the work yourself -- delegate everything.
- Break the task into subtasks using task_add (always include runId: ${run.id})
- Follow the delegation workflow above for each task
- Review plans submitted by teammates via task_approve_plan or task_reject_plan
- Monitor progress via job_status
- Synthesise and deliver the final result
` : ""}${job.team.config.planApproval ? `
## Plan Approval

This job requires plan approval. Before you can claim a task:
1. The assigned agent must call task_submit_plan with a detailed plan
2. You review and call task_approve_plan or task_reject_plan
3. Only after approval should you call task_claim and spawn the agent

Review plans carefully. Reject with specific feedback if the plan is incomplete or risky.
` : ""}${job.team.config.sandbox?.enabled ? buildCoordinatorSandboxSection(job) : ""}
Job ID: ${job.id}`;
}

export function buildJobPlanningPrompt(job: Job): string {
  const memberList = job.team.members
    .map((m) => `- ${m.agentId} (${m.role})${m.capabilities?.length ? `: ${m.capabilities.join(", ")}` : ""}`)
    .join("\n");
  const workspaceLines = formatWorkspaceList(job.workspaces);

  return `You are the coordinator for job: "${job.title}". Your role right now is PLANNING, not execution.

## Job Objective

${job.description}

## Workspaces

${workspaceLines}

## Team

${memberList}

## Your Task

Analyse this job and create a phased plan. For each phase:
- A clear title and description
- Dependencies on earlier phases/runs
- Rough scope and expected outputs
- Risks, unknowns, and assumptions

Use rolling-wave planning: detail the next run thoroughly and sketch later runs at a higher level.

## Planning Workflow

1. Break the work into phased runs
2. Save the living plan with \`job_plan_save\`
3. Create planned runs with \`run_create\` (with \`dependsOn\` and \`order\`)
4. Send the proposed plan to the operator via \`teammate_message(toAgentId: "operator", inputNeeded: true)\`
5. Wait for operator feedback before executing
6. After approval, start the next run using \`run_start\`

After each run completion:
1. Review the completion summary
2. Update the living plan with \`job_plan_save\`
3. Re-evaluate upcoming phases
4. Coordinate with the operator on significant pivots
5. Start the next unblocked run

The operator will reply directly in this conversation. Wait for their response before proceeding. If there is no operator response, do not continue execution.

## Important

- Do NOT create/execute task work yourself. Run coordinators handle task-level delegation.
- Keep context lean. Rehydrate with \`job_plan_get\` when needed.
- Treat the plan as the source of truth for sequencing and checkpoints.
- At each checkpoint, actively choose: continue, adapt, or stop.

## Available Tools

- \`job_plan_save\`
- \`job_plan_get\`
- \`run_create\`
- \`run_start\`
- \`run_complete\`
- \`job_status\`
- \`teammate_message\`
- \`teammate_inbox\`

Job ID: ${job.id}`;
}

export function buildJobResumePrompt(job: Job, pendingTasks: Task[]): string {
  const memberList = job.team.members
    .map((m) => `- ${m.agentId} (${m.role})${m.capabilities?.length ? `: ${m.capabilities.join(", ")}` : ""}`)
    .join("\n");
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

  return `You are resuming coordination of job: "${job.title}". Tasks were escalated or retried and need to be picked up.

## Workspaces

${workspaceLines}

## Internal Team

You are the ${job.team.coordinator.role}.${job.team.coordinator.mode === "delegate" ? " You are in delegate mode -- do not do the work yourself." : ""}

Team members:
${memberList}

## Pending Tasks

${taskLines || "No pending tasks."}

## What To Do

Check \`job_status\` first to see the full picture before acting.

For each pending/approved task above, follow the delegation workflow:
1. Call \`task_claim\` with the task ID and job ID
2. Call \`sessions_spawn\` targeting the appropriate agent. Always include a short \`label\` (the task title). Include taskId, jobId, runId, and task workspace indexes. Add:
   "Before ending, decide: Did every part of this task succeed without errors? YES → call task_complete(taskId, jobId, result). NO → call task_fail(taskId, jobId, reason). Call task_fail if ANY of the following is true: an error or exception occurred, a file/resource was missing, a command returned a non-zero exit code, output was wrong or unexpected, the task only partially completed, or you had to skip or work around any requirement. Do not call task_complete as a fallback when things went wrong. Do not end your session without calling one of these two tools."
3. Note the \`childSessionKey\` from the spawn response
4. Call \`task_link_session\` with the task ID and the childSessionKey
5. When the agent's result is announced back to you:
   - Call \`job_status\` to verify the task state updated
   - If still "claimed", call \`task_complete\` or \`task_fail\` yourself
   - Immediately proceed to the next pending/unblocked task

If a task previously failed, consider assigning it to a different agent or adjusting the instructions.

If a problem requires human intervention, use \`teammate_message\` with \`toAgentId: "operator", inputNeeded: true\`.

CRITICAL: Do not stop until ALL tasks are done or failed and you have delivered the final result. After each announcement, immediately check for more work.
${job.team.config.sandbox?.enabled ? "\n" + buildCoordinatorSandboxSection(job) : ""}
Job ID: ${job.id}`;
}
