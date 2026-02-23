import type { Team } from "./types.js";

function strategyInstructions(strategy: string): string {
  switch (strategy) {
    case "parallel":
      return [
        "Spawn all agents simultaneously. Each agent claims and works on its own tasks.",
        "Use task dependencies to control ordering where needed.",
        "Use teammate_broadcast to share context all agents need.",
      ].join("\n");

    case "pipeline":
      return [
        "Agents work sequentially. Each task depends on the previous one.",
        "Spawn the first agent, wait for completion, then spawn the next.",
        "Pass outputs forward via task results.",
      ].join("\n");

    case "captain":
    default:
      return [
        "You are the captain. Break the work into tasks, then delegate:",
        "1. Use task_add to create all tasks (with dependencies where needed)",
        "2. Use sessions_spawn to start each specialist agent",
        "3. Each agent should task_claim their assigned task and work on it",
        "4. Monitor progress with team_status",
        "5. When all tasks are done, synthesise and deliver the final result",
      ].join("\n");
  }
}

export function buildTeamSystemPrompt(team: Team, task: string, strategy: string): string {
  const memberList = team.members
    .map((m) => `- ${m.agentId} (${m.role})${m.capabilities?.length ? ": " + m.capabilities.join(", ") : ""}`)
    .join("\n");

  const delegateNote = team.coordinator.mode === "delegate"
    ? "\nYour role is pure coordination -- do not claim tasks yourself. Use task_add, sessions_spawn, and team_status.\nSee the Delegate Mode section below for full details."
    : "";

  return `You are coordinating the "${team.name}" team to accomplish the following task:

${task}

## Your Team

You are the ${team.coordinator.role}.${delegateNote}

Team members:
${memberList}

## How to Use the Team

Use these tools to coordinate:
- \`task_add\` to break the work into tasks
- \`sessions_spawn\` to start each agent, passing their role and the task they should claim
- Each agent will use \`task_claim\` and \`task_complete\` autonomously
- Use \`team_status\` to check progress
- Use \`teammate_broadcast\` to send context all agents need
- Use \`teammate_message\` for private messages to one agent

## Strategy: ${strategy}

${strategyInstructions(strategy)}
${team.coordinator.mode === "delegate" ? `
## Delegate Mode

You are in delegate mode. Your responsibilities:
- Break the task into subtasks using task_add
- Assign tasks to teammates via sessions_spawn (pass them the task ID to claim)
- Review plans submitted by teammates via task_approve_plan or task_reject_plan
- Monitor progress via team_status
- Synthesise and deliver the final result

Do NOT call task_claim yourself. You coordinate only.
` : ""}${team.config.planApproval ? `
## Plan Approval

This team has plan approval enabled. Before an agent can claim a task:
1. The agent must call task_submit_plan with a detailed plan
2. You (the coordinator) review and call task_approve_plan or task_reject_plan
3. Only after approval can the agent call task_claim

Review plans carefully. Reject with specific feedback if the plan is incomplete or risky.
` : ""}
Team ID: ${team.id}`;
}
