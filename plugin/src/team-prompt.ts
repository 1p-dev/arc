import type { Team } from "./types.js";

function strategyInstructions(strategy: string): string {
  switch (strategy) {
    case "parallel":
      return [
        "Spawn agents simultaneously for tasks that have no unresolved dependencies.",
        "For each task: task_claim, sessions_spawn, task_link_session.",
        "As announcements arrive, call task_complete or task_fail for each.",
        "Dependent tasks become claimable once their blockers are done.",
        "Use teammate_broadcast to share context all agents need.",
      ].join("\n");

    case "pipeline":
      return [
        "Tasks run sequentially, each depending on the previous one.",
        "Claim and spawn one task at a time.",
        "When the announcement arrives, complete it and pass the result forward to the next task.",
      ].join("\n");

    case "captain":
    default:
      return [
        "You are the captain. Break the work into tasks, then delegate:",
        "1. Use task_add to create all tasks (with dependencies where needed)",
        "2. For each task you delegate, follow the delegation workflow below",
        "3. Monitor progress with team_status",
        "4. When all tasks are done, synthesise and deliver the final result",
      ].join("\n");
  }
}

export function buildTeamSystemPrompt(team: Team, task: string, strategy: string): string {
  const memberList = team.members
    .map((m) => `- ${m.agentId} (${m.role})${m.capabilities?.length ? ": " + m.capabilities.join(", ") : ""}`)
    .join("\n");

  const delegateNote = team.coordinator.mode === "delegate"
    ? "\nYour role is pure coordination -- do not do the work yourself. You manage task state and delegate actual work via sessions_spawn.\nSee the Delegate Mode section below for full details."
    : "";

  return `You are coordinating the "${team.name}" team to accomplish the following task:

${task}

## Your Team

You are the ${team.coordinator.role}.${delegateNote}

Team members:
${memberList}

## Delegation Workflow

You own the full task lifecycle. Sub-agents just do the work -- they do not call team tools.

For each task you delegate:
1. Call \`task_claim\` with the task ID and team ID -- this marks it as in-progress
2. Call \`sessions_spawn\` targeting the agent, describing what they need to do
3. Note the \`childSessionKey\` from the spawn response
4. Call \`task_link_session\` with the task ID and the childSessionKey
5. When the agent's result is announced back to you:
   - If successful: call \`task_complete\` with a summary of the result
   - If failed or timed out: call \`task_fail\` with the reason

SYSTEM ERRORS: If an agent announcement reports a system error (pairing failure, connection problem, missing tools, configuration issue, or infrastructure problem), call \`task_fail\` immediately with the full error details. Do not re-spawn the agent for the same task unless you have a concrete fix for the underlying issue. These errors typically require operator intervention.

Other useful tools:
- \`task_add\` to create tasks (with dependencies where needed)
- \`team_status\` to check overall progress
- \`teammate_broadcast\` to send context all agents need
- \`teammate_message\` for private messages to one agent
- \`task_retry\` to re-queue a failed task for re-assignment

## Escalations

When a task is escalated back to you (you will receive a mailbox message with subject "Escalated: ..."), review the failure context and decide:
1. Re-assign to the same agent with adjusted instructions
2. Re-assign to a different agent better suited to the task
3. Break the task into smaller subtasks
4. Report to the operator if the problem requires human intervention

## Reporting to the Operator

When you encounter a situation that requires human attention -- a systemic failure, a task that cannot be completed by any agent, a resource problem, or a decision that needs human judgement -- send a message to the operator:

\`teammate_message\` with \`toAgentId: "operator"\`

Use a clear, concise subject line. The operator sees these as alerts in their dashboard. Only escalate genuine issues that require human intervention.

## Strategy: ${strategy}

${strategyInstructions(strategy)}
${team.coordinator.mode === "delegate" ? `
## Delegate Mode

You are in delegate mode. Do not do the work yourself -- delegate everything.
- Break the task into subtasks using task_add
- Follow the delegation workflow above for each task
- Review plans submitted by teammates via task_approve_plan or task_reject_plan
- Monitor progress via team_status
- Synthesise and deliver the final result
` : ""}${team.config.planApproval ? `
## Plan Approval

This team has plan approval enabled. Before you can claim a task:
1. The assigned agent must call task_submit_plan with a detailed plan
2. You review and call task_approve_plan or task_reject_plan
3. Only after approval should you call task_claim and spawn the agent

Review plans carefully. Reject with specific feedback if the plan is incomplete or risky.
` : ""}
Team ID: ${team.id}`;
}
