/**
 * Row <-> object mapping for the orchestration store.
 *
 * Every read in this directory goes through one of these six functions, so the
 * coercions they apply -- a blank optional column reads as absent, a JSON
 * column falls back to its empty shape, a half-written team is made whole --
 * are applied once for every consumer rather than repeated at each call site.
 */

import type {
  Job,
  JobTeam,
  MailboxMessage,
  Run,
  Task,
  TaskActivity,
  TaskActivityKind,
  TeamMember,
} from "../../orchestration/types.js";
import { isMessageOrigin } from "../../sessions/message-origin.js";
import {
  normalizeScheduledJobs,
  normalizeScheduledJobsCarrier,
  type ScheduledJobsStamp,
} from "../../sessions/turn-scheduled-jobs.js";

// ---------------------------------------------------------------------------
// SQLite binding helper -- node:sqlite rejects undefined values
// ---------------------------------------------------------------------------

/** Convert undefined to null for SQLite parameter binding. */
function sql(value: unknown): import("node:sqlite").SQLInputValue {
  return (value === undefined ? null : value) as import("node:sqlite").SQLInputValue;
}

// ---------------------------------------------------------------------------
// Row ↔ Object helpers
// ---------------------------------------------------------------------------

/**
 * The scheduled jobs a job row records (its `scheduledJobs` column, a JSON
 * list) with their maker stamps (`scheduledJobMakers`, a JSON map written with
 * the list; none on a row an older build wrote), or none. A value that will
 * not parse throws, as every JSON column here does, so a reader judging the
 * job refuses rather than reading it as none.
 */
function scheduledJobsOfJobRow(row: { scheduledJobs?: unknown; scheduledJobMakers?: unknown }): ScheduledJobsStamp {
  const parsed = (value: unknown): unknown => (typeof value === "string" && value ? JSON.parse(value) : undefined);
  return normalizeScheduledJobsCarrier({
    scheduledJobs: normalizeScheduledJobs(parsed(row.scheduledJobs)),
    scheduledJobMakers: parsed(row.scheduledJobMakers),
  });
}

function rowToJob(row: Record<string, unknown>): Job {
  return {
    id: row.id as string,
    slug: (row.slug as string) || undefined,
    title: row.title as string,
    shortDescription: (row.shortDescription as string) || undefined,
    description: row.description as string,
    status: row.status as Job["status"],
    createdAt: row.createdAt as string,
    updatedAt: row.updatedAt as string,
    workspaces: JSON.parse((row.workspaces as string) || "[]"),
    team: normaliseJobTeam(JSON.parse((row.team as string) || "{}")),
    orchestrator: row.orchestrator ? JSON.parse(row.orchestrator as string) : undefined,
    runs: JSON.parse((row.runs as string) || "[]"),
    createdByAgent: (row.createdByAgent as string) || undefined,
    createdBySession: (row.createdBySession as string) || undefined,
    ...(isMessageOrigin(row.origin) ? { origin: row.origin } : {}),
    ...scheduledJobsOfJobRow(row),
    ...(row.ownerAuthorityWithheld === 1 || row.ownerAuthorityWithheld === true
      ? { ownerAuthorityWithheld: true as const }
      : {}),
    operatorDeviceDenial: (row.operatorDeviceDenial as string) || undefined,
    operatorSession: (row.operatorSession as string) || undefined,
    plan: (row.plan as string) || undefined,
    planUpdatedAt: (row.planUpdatedAt as string) || undefined,
  };
}

/**
 * Coerce a raw parsed `team` value into a well-shaped JobTeam.
 *
 * Historical writes (notably an E2E test path observed 2026-05-30 on mai)
 * have left rows with only `{"coordinator": {...}}` — no `members`, no
 * `config`. Any downstream call that does `job.team.members.some(...)`
 * or `job.team.config.planApproval` would then throw, and because that
 * throw bubbles out of `before_prompt_build` Player One silently falls back
 * to its native base prompt — no skills get force-loaded. Normalising at
 * this single boundary protects every consumer of `listJobs()` / `getJob()`
 * without each caller having to repeat the guard.
 */
function normaliseJobTeam(raw: unknown): JobTeam {
  const base = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const members = Array.isArray(base.members) ? (base.members as TeamMember[]) : [];
  const config =
    base.config && typeof base.config === "object" ? (base.config as JobTeam["config"]) : { planApproval: false };
  const coordinator: JobTeam["coordinator"] =
    base.coordinator && typeof base.coordinator === "object"
      ? (base.coordinator as JobTeam["coordinator"])
      : { agentId: "", role: "coordinator", mode: "normal" };
  return { coordinator, members, config };
}

function rowToTask(row: Record<string, unknown>): Task {
  return {
    id: row.id as string,
    jobId: row.jobId as string,
    runId: row.runId as string,
    title: row.title as string,
    description: row.description as string,
    status: row.status as Task["status"],
    assignedTo: (row.assignedTo as string) || undefined,
    dependsOn: JSON.parse((row.dependsOn as string) || "[]"),
    createdBy: row.createdBy as string,
    createdAt: row.createdAt as string,
    claimedAt: (row.claimedAt as string) || undefined,
    completedAt: (row.completedAt as string) || undefined,
    result: (row.result as string) || undefined,
    plan: (row.plan as string) || undefined,
    planApprovedBy: (row.planApprovedBy as string) || undefined,
    sessionKey: (row.sessionKey as string) || undefined,
    workspaceIndexes: JSON.parse((row.workspaceIndexes as string) || "[]"),
    artifacts: JSON.parse((row.artifacts as string) || "[]"),
    recoveryAttempts: typeof row.recoveryAttempts === "number" ? row.recoveryAttempts : 0,
    // The note explains the current assignee, so a task with none has none to
    // explain: every path that hands a task back clears `assignedTo`, and this
    // keeps them from each having to clear the note too.
    ...(row.assignedTo ? readAssignment(row.assignment) : {}),
  };
}

function readAssignment(raw: unknown): Pick<Task, "assignment"> {
  if (typeof raw !== "string" || !raw) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? { assignment: parsed as NonNullable<Task["assignment"]> }
      : {};
  } catch {
    return {};
  }
}

function rowToRun(row: Record<string, unknown>): Run {
  const rawOrder = row.order;
  const parsedOrder =
    typeof rawOrder === "number" ? rawOrder : typeof rawOrder === "string" ? Number.parseInt(rawOrder, 10) : 0;

  return {
    id: row.id as string,
    jobId: row.jobId as string,
    instruction: row.instruction as string,
    createdAt: row.createdAt as string,
    status: row.status as Run["status"],
    tasks: JSON.parse((row.tasks as string) || "[]"),
    dependsOn: JSON.parse((row.dependsOn as string) || "[]"),
    plan: (row.plan as string) || undefined,
    summary: (row.summary as string) || undefined,
    order: Number.isFinite(parsedOrder) ? parsedOrder : 0,
    coordinatorSessionKey: (row.coordinatorSessionKey as string) || undefined,
  };
}

function rowToActivity(row: Record<string, unknown>): TaskActivity {
  return {
    id: row.id as string,
    jobId: row.jobId as string,
    taskId: row.taskId as string,
    kind: row.kind as TaskActivityKind,
    agent: row.agent as string,
    message: (row.message as string) || undefined,
    timestamp: row.timestamp as string,
    sessionKey: (row.sessionKey as string) || undefined,
  };
}

function rowToMessage(row: Record<string, unknown>): MailboxMessage {
  const rawInputNeeded = row.inputNeeded;
  const inputNeeded =
    rawInputNeeded === 1 || rawInputNeeded === "1" || rawInputNeeded === true || rawInputNeeded === "true";

  return {
    id: row.id as string,
    jobId: row.jobId as string,
    taskId: (row.taskId as string) || undefined,
    fromAgentId: row.fromAgentId as string,
    toAgentId: (row.toAgentId as string) || undefined,
    inputNeeded,
    alertKind: (row.alertKind as "task_failure") || undefined,
    subject: (row.subject as string) || undefined,
    body: row.body as string,
    sentAt: row.sentAt as string,
    readBy: JSON.parse((row.readBy as string) || "[]"),
  };
}

export { normaliseJobTeam, rowToActivity, rowToJob, rowToMessage, rowToRun, rowToTask, scheduledJobsOfJobRow, sql };
