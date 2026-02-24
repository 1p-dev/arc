import * as fs from "fs/promises";
import { randomUUID } from "crypto";
import { teamsDir } from "./paths.js";
import {
  listTeams,
  getTeam,
  listTasks,
  saveTasks,
  saveTeam,
  listMessages,
  saveMessages,
  listActivities,
  appendActivity,
  buildActivity,
} from "./registry.js";
import type { Team, Task } from "./types.js";

const POLL_INTERVAL_MS = 30_000;
const CLAIMED_TIMEOUT_MS = 10 * 60 * 1000;
const PLANNING_TIMEOUT_MS = 10 * 60 * 1000;
const RECENT_ACTIVITY_MS = 5 * 60 * 1000;
const IDLE_THRESHOLD_MS = 2 * 60 * 1000;
const RESUME_COOLDOWN_MS = 90_000;
const MAX_RESUME_ATTEMPTS = 3;
const AGENT = "orchestrator";

interface Logger {
  info: (msg: string) => void;
  error: (msg: string) => void;
}

function canSetNeedsResume(team: Team): boolean {
  if (!team.orchestrator) return true;
  if ((team.orchestrator.resumeAttempts ?? 0) >= MAX_RESUME_ATTEMPTS) return false;
  if (!team.orchestrator.lastResumedAt) return true;
  return Date.now() - new Date(team.orchestrator.lastResumedAt).getTime() > RESUME_COOLDOWN_MS;
}

function setNeedsResume(team: Team, reason: string): void {
  team.orchestrator = {
    ...team.orchestrator,
    needsResume: true,
    needsResumeReason: reason,
    needsResumeSince: team.orchestrator?.needsResumeSince ?? new Date().toISOString(),
  };
}

async function alertOperator(team: Team, message: string): Promise<void> {
  const msgs = await listMessages(team.id);
  msgs.push({
    id: randomUUID(),
    teamId: team.id,
    fromAgentId: AGENT,
    toAgentId: "operator",
    subject: `Orchestrator alert: ${team.name}`,
    body: message,
    sentAt: new Date().toISOString(),
    readBy: [],
  });
  await saveMessages(team.id, msgs);
}

async function resetTask(
  team: Team,
  task: Task,
  tasks: Task[],
  reason: string,
): Promise<void> {
  const hadApprovedPlan = task.plan && task.planApprovedBy;
  const wasPlanning = task.status === "planning";

  task.status = hadApprovedPlan && !wasPlanning ? "approved" : "pending";
  task.assignedTo = undefined;
  task.claimedAt = undefined;
  task.completedAt = undefined;
  task.sessionKey = undefined;
  task.result = undefined;
  if (wasPlanning) {
    task.plan = undefined;
    task.planApprovedBy = undefined;
  }

  await saveTasks(team.id, tasks);
  await appendActivity(team.id, buildActivity(team.id, task.id, "escalated", AGENT, reason));

  // Message the coordinator
  const msgs = await listMessages(team.id);
  msgs.push({
    id: randomUUID(),
    teamId: team.id,
    fromAgentId: AGENT,
    toAgentId: team.coordinator.agentId,
    subject: `Auto-recovered: ${task.title}`,
    body: `${reason}\n\nThe task is now "${task.status}" and ready for re-assignment.`,
    sentAt: new Date().toISOString(),
    readBy: [],
  });
  await saveMessages(team.id, msgs);
}

async function checkTeam(team: Team, logger: Logger): Promise<void> {
  const tasks = await listTasks(team.id);
  const activities = await listActivities(team.id);
  const now = Date.now();
  let needsResume = false;
  let resumeReason = "";

  // A. Stuck claimed tasks
  for (const task of tasks) {
    if (task.status !== "claimed" || !task.claimedAt) continue;
    const age = now - new Date(task.claimedAt).getTime();
    if (age < CLAIMED_TIMEOUT_MS) continue;

    // Check for recent activity on this task (heartbeat)
    const taskActivities = activities.filter((a) => a.taskId === task.id);
    const latest = taskActivities[taskActivities.length - 1];
    if (latest && now - new Date(latest.timestamp).getTime() < RECENT_ACTIVITY_MS) continue;

    const mins = Math.round(age / 60_000);
    const reason = `Task stuck in claimed for ${mins}m (agent likely died)`;
    logger.info(`orchestrator: ${reason} -- "${task.title}" in team "${team.name}"`);
    await resetTask(team, task, tasks, reason);
    needsResume = true;
    resumeReason = reason;
  }

  // B. Stuck planning tasks
  for (const task of tasks) {
    if (task.status !== "planning") continue;
    const taskActivities = activities.filter((a) => a.taskId === task.id);
    const latest = taskActivities[taskActivities.length - 1];
    const lastTime = latest ? new Date(latest.timestamp).getTime() : new Date(task.createdAt).getTime();
    if (now - lastTime < PLANNING_TIMEOUT_MS) continue;

    const reason = "Task stuck in planning (no activity for 10m)";
    logger.info(`orchestrator: ${reason} -- "${task.title}" in team "${team.name}"`);
    await resetTask(team, task, tasks, reason);
    needsResume = true;
    resumeReason = reason;
  }

  // C. Unhandled failed tasks
  for (const task of tasks) {
    if (task.status !== "failed") continue;
    const taskActivities = activities.filter((a) => a.taskId === task.id);
    const hasEscalation = taskActivities.some(
      (a) => (a.kind === "escalated" || a.kind === "retried") && a.agent !== task.assignedTo,
    );
    if (hasEscalation) continue;

    logger.info(`orchestrator: unhandled failure -- "${task.title}" in team "${team.name}"`);
    await appendActivity(team.id, buildActivity(team.id, task.id, "escalated", AGENT, "Unhandled failure detected by orchestrator"));

    const msgs = await listMessages(team.id);
    msgs.push({
      id: randomUUID(),
      teamId: team.id,
      fromAgentId: AGENT,
      toAgentId: team.coordinator.agentId,
      subject: `Unhandled failure: ${task.title}`,
      body: `Task "${task.title}" (${task.id}) failed but was never escalated.\n\nResult: ${task.result ?? "(none)"}`,
      sentAt: new Date().toISOString(),
      readBy: [],
    });
    await saveMessages(team.id, msgs);
    await alertOperator(team, `Task "${task.title}" in team "${team.name}" failed with no escalation. Result: ${task.result?.slice(0, 200) ?? "(none)"}`);
    needsResume = true;
    resumeReason = `Unhandled failure: "${task.title}"`;
  }

  // D. Idle coordinator -- pending tasks, nobody working
  if (!needsResume) {
    const pendingCount = tasks.filter((t) => ["pending", "approved"].includes(t.status)).length;
    const claimedCount = tasks.filter((t) => t.status === "claimed").length;
    if (pendingCount > 0 && claimedCount === 0) {
      // Check if any activity recently
      const allRecent = activities.filter((a) => now - new Date(a.timestamp).getTime() < IDLE_THRESHOLD_MS);
      if (allRecent.length === 0) {
        needsResume = true;
        resumeReason = `${pendingCount} pending task(s) with no active work`;
        logger.info(`orchestrator: idle coordinator -- ${resumeReason} in team "${team.name}"`);
      }
    }
  }

  // Set the flag if warranted
  if (needsResume) {
    if (canSetNeedsResume(team)) {
      setNeedsResume(team, resumeReason);
      await saveTeam(team);
    } else if ((team.orchestrator?.resumeAttempts ?? 0) >= MAX_RESUME_ATTEMPTS && !team.orchestrator?.needsResume) {
      // Already hit max attempts, alert operator once
      await alertOperator(
        team,
        `Coordinator for team "${team.name}" has failed to resume after ${MAX_RESUME_ATTEMPTS} attempts. Manual intervention required.`,
      );
    }
  }
}

async function startupRecovery(logger: Logger): Promise<void> {
  logger.info("orchestrator: running startup recovery scan");
  const teams = await listTeams();

  for (const team of teams) {
    const tasks = await listTasks(team.id);
    const inFlight = tasks.filter((t) => ["claimed", "planning"].includes(t.status));
    if (inFlight.length === 0) continue;

    logger.info(`orchestrator: team "${team.name}" has ${inFlight.length} in-flight task(s) after restart`);

    for (const task of inFlight) {
      await resetTask(team, task, tasks, `Recovered after gateway restart (was ${task.status})`);
    }

    // Reset attempts on fresh restart so the coordinator gets a fair chance
    team.orchestrator = {
      ...team.orchestrator,
      needsResume: true,
      needsResumeReason: `Gateway restart: ${inFlight.length} in-flight task(s) recovered`,
      needsResumeSince: new Date().toISOString(),
      resumeAttempts: 0,
    };
    await saveTeam(team);
  }
}

export function createOrchestrationService() {
  let timer: ReturnType<typeof setInterval> | null = null;

  return {
    id: "team-orchestration",

    async start(ctx: { logger: Logger }) {
      await fs.mkdir(teamsDir(), { recursive: true });
      await startupRecovery(ctx.logger);

      timer = setInterval(async () => {
        try {
          const teams = await listTeams();
          for (const team of teams) {
            await checkTeam(team, ctx.logger);
          }
        } catch (err) {
          ctx.logger.error(`orchestrator poll error: ${err}`);
        }
      }, POLL_INTERVAL_MS);
    },

    async stop() {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
}
