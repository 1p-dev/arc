import { randomUUID } from "crypto";
import { createTaskAddTool } from "../agents/tools/jobs/task-add.js";
import { isOwnerOperatorCaller } from "../gateway/server-methods/agent-config-writer.js";
import type { GatewayClient } from "../gateway/server-methods/types.js";
import { emitJobDeleted, emitJobUpdated, emitWorkspaceFilesUpdated } from "../infra/domain-events/publishers.js";
import { getTaggedLogger } from "../logging/tagged-log.js";
import { createTaggedLogger } from "../logging/tagged-log.js";
import type { MailboxMessage, Run, WorkspaceRef } from "../orchestration/types.js";
import { findWorkspaceRefInputProblems } from "../orchestration/types.js";
import { getPlayerOneBuildInfo as getBuildInfo } from "../platform/build-info.js";
import { getOrchestrationDb as getDb, sqlParams } from "../player-one-db/orchestration-store.js";
import type { PlayerOnePluginApi } from "../plugins/types.js";
import { projectIdsForJobNotifications } from "../projects/notification-projects.js";
import { projectMembershipSet } from "../projects/store.js";
import { findOwningWorkspaceIdForLocalPath } from "../search/search-documents.js";
import {
  listWorkspaceDirectory,
  readWorkspaceFileForDownload,
  searchWorkspace,
  writeWorkspaceFileFromBase64,
} from "../workspaces/files.js";
import { maybeRecordUpload, base64ByteLength } from "../workspaces/large-upload-tracker.js";
import { workspaceFindByLocalPath, ensureNamedWorkspaceForLocalPath } from "../workspaces/manager.js";
import { revalidateWorkspaceCommit } from "../workspaces/tools/shared.js";
import { cancelJob } from "./lifecycle/cancel.js";
import { rearmJobForResume } from "./lifecycle/resume.js";
import {
  backfillRunSessionKeys,
  ensureJobWorkspace,
  ensureJobWorkspaceSelection,
  makeCoordinationSessionKey,
  normaliseLocalPath,
  workspaceErrorMessage,
} from "./model/coordination-context.js";
import { fileCoordinatorSessionInJobProject } from "./model/coordinator-project.js";
import { buildJobResumePrompt } from "./model/prompt.js";
import { orderJobRuns } from "./model/run-order.js";
import { clearOperatorAttention, deriveRunStatus, resumeBudgetExhausted } from "./model/safety.js";
import type { SessionInputDeliver } from "./orchestrator/completion-turn.js";
import { withdrawJobInboxEntrySafely } from "./orchestrator/job-inbox-entry.js";
import { withJobLock } from "./orchestrator/job-mutex.js";
import { resumeJob } from "./orchestrator/orchestrator.js";
import { sendTaskResumeNudges } from "./orchestrator/task-resume-nudge.js";
import { appendActivity, buildActivity, listActivities } from "./store/activities.js";
import { listJobsView, type JobView } from "./store/job-views.js";
import {
  clearJobs,
  deleteJob,
  deleteRun,
  getJob,
  countActiveRuns,
  listActiveJobs,
  listJobs,
  listJobsPaged,
  saveJob,
  toJobSummary,
} from "./store/jobs.js";
import { listMessages, saveMessages } from "./store/mailbox.js";
import { appendJobRunId, insertRun, listRuns, updateRun } from "./store/runs.js";
import { listJobSessions } from "./store/task-sessions.js";
import { listTasks, listTasksByAgent, saveTasks } from "./store/tasks.js";

function refuseNonOwnerJobMutation(
  client: GatewayClient | null | undefined,
  respond: (ok: boolean, payload?: unknown) => void,
): boolean {
  if (client && !isOwnerOperatorCaller(client)) {
    respond(false, { error: "owner_only", message: "Only an owner connection may modify or run jobs." });
    return true;
  }
  return false;
}

/**
 * Register every `job.*` runtime method plus the closely-related `agent.tasks`
 * lookup. Covers job lifecycle (list / get / close / delete / clear), run
 * orchestration (runs / runStart / run / approvePlan / rejectPlan /
 * retryTask), task readouts (tasks / messages / activities / taskDetail),
 * operator inbox + read-marking, usage analytics, the per-job workspace
 * browser (list / search / download / upload), and the orchestrator
 * health-check sweep that drives completion + resume nudges.
 *
 * The healthCheck handler calls `api.runtime.subagent.run` (to fire the
 * coordinator-resume) and `api.logger` (for tagged logging) — both come from
 * the `api` parameter. No other shared closure state.
 */
// Operator-inbox alert projection ------------------------------------------
// The inbox bell + dashboard only display a short preview and (for the bell)
// need a session-key / run-id to deep-link on click. The full body is a
// multi-KB completion summary with every deliverable link — never read by
// those surfaces. `toMailboxAlert` ships a preview plus the navigation hints
// extracted from the FULL body (so truncation can't break the deep-link), and
// includes the full body only for the Messages page (preview:false), which
// fuzzy-searches it. job.messages still serves full bodies for the per-job view.
const INBOX_BODY_PREVIEW_CHARS = 200;
const INBOX_SESSION_KEY_RE = /\bagent:[^\s)\],;]+/;
const INBOX_RUN_ID_RE = /\(([0-9a-fA-F-]{36})\)/g;

type MailboxAlert = {
  id: string;
  jobId: string;
  taskId?: string;
  fromAgentId: string;
  toAgentId?: string;
  inputNeeded?: boolean;
  alertKind?: "task_failure";
  subject?: string;
  bodyPreview: string;
  sessionKeyHint?: string;
  runIdHints: string[];
  body?: string;
  sentAt: string;
  readBy: string[];
  projectId?: string;
};

function toMailboxAlert(msg: MailboxMessage, includeBody: boolean, projectId?: string): MailboxAlert {
  const body = msg.body ?? "";
  const sessionKeyHint = body.match(INBOX_SESSION_KEY_RE)?.[0]?.replace(/[),.;]+$/, "");
  const runIdHints = Array.from(body.matchAll(INBOX_RUN_ID_RE), (m) => m[1]);
  const bodyPreview =
    body.length > INBOX_BODY_PREVIEW_CHARS ? `${body.slice(0, INBOX_BODY_PREVIEW_CHARS).trimEnd()}…` : body;
  return {
    id: msg.id,
    jobId: msg.jobId,
    taskId: msg.taskId,
    fromAgentId: msg.fromAgentId,
    toAgentId: msg.toAgentId,
    inputNeeded: msg.inputNeeded,
    alertKind: msg.alertKind,
    subject: msg.subject,
    bodyPreview,
    sessionKeyHint,
    runIdHints,
    ...(includeBody ? { body } : {}),
    sentAt: msg.sentAt,
    readBy: msg.readBy,
    projectId,
  };
}

export function filterOperatorInboxJobsByProject<T extends { id: string }>(jobs: T[], projectId?: string): T[] {
  if (!projectId) {
    return jobs;
  }
  const allowedJobIds = projectMembershipSet(projectId, "job");
  return jobs.filter((job) => allowedJobIds.has(job.id));
}

// How an operator-initiated job.* call names its caller to the agents it
// interrupts. "the operator" is a fact the auth gate enforces rather than a
// guess: job.cancel is not a node-role method, so `isRoleAuthorizedForMethod`
// refuses every role but `operator` before a handler runs.
//
// The connecting client is added where there is one, because "which surface
// did they press it in" is the part that is actually informative -- the same
// thing `resolveControlPlaneActor` records as `actor` in the audit line.
// The client ID and NOT `displayName`: `id` is a closed union the connect
// schema validates (GatewayClientIdSchema), while `displayName` is caller-set
// free text, and this string lands in the prompt of a worker mid-turn.
export function operatorCallerLabel(client: GatewayClient | null | undefined): string {
  const clientId = client?.connect?.client?.id;
  const named = typeof clientId === "string" ? clientId.trim() : "";
  return named ? `the operator (${named})` : "the operator";
}

const log = getTaggedLogger("job-rpc");

/** What a person sees when a job start is refused because its project cannot be read: plain, with no internal ids. */
const JOB_PROJECT_UNAVAILABLE_MESSAGE = "Couldn't read this job's project, so it didn't start. Try again in a moment.";

/**
 * Refuse a job start whose project cannot be read: the coordinator must not run on another project's accounts. The
 * detail goes to the log, not the person.
 */
function refuseJobProjectUnavailable(
  respond: (ok: boolean, payload: Record<string, unknown>) => void,
  jobId: string,
  error: unknown,
): void {
  log.warn(
    { evt: "job-start-project-unavailable", job: jobId, error: error instanceof Error ? error.message : String(error) },
    "the job's project could not be read; start refused rather than run on another pool",
  );
  respond(false, { error: "project_unavailable", message: JOB_PROJECT_UNAVAILABLE_MESSAGE });
}

export function registerJobRpcs(api: PlayerOnePluginApi): void {
  api.registerGatewayMethod("job.ping", async ({ respond }: any) => {
    const jobs = await listJobs();
    const build = getBuildInfo();
    respond(true, { ok: true, jobCount: jobs.length, build });
  });

  api.registerGatewayMethod("job.list", async ({ params, respond }: any) => {
    try {
      const { search, status, view, projectId, offset, limit, summary } = (params ?? {}) as {
        search?: string;
        status?: string;
        view?: JobView;
        projectId?: string;
        offset?: number;
        limit?: number;
        summary?: boolean;
      };
      // `view` => server-side derived-state classification + tab counts +
      // pagination (the dashboard path). The result is already summary-projected
      // and carries `counts` for every tab, so the UI never pulls the whole list
      // to derive them client-side.
      if (view) {
        const result = await listJobsView({ view, search, projectId, offset, limit });
        respond(true, result);
        return;
      }
      // `summary: true` strips each job's large free-text fields (description,
      // plan) so list/dashboard views aren't shipped hundreds of KB on every
      // refresh. Default stays full-fat for backward compatibility.
      // If any filter/pagination params are provided, use paged query
      if (search || status || projectId || typeof offset === "number" || typeof limit === "number") {
        const result = await listJobsPaged({ search, status: status as any, projectId, offset, limit });
        respond(true, summary ? { ...result, jobs: result.jobs.map(toJobSummary) } : result);
      } else {
        // Backward compat: return plain array when no params
        const jobs = await listJobs();
        respond(true, summary ? jobs.map(toJobSummary) : jobs);
      }
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to list jobs" });
    }
  });

  // Lightweight header-badge stat: just the active-run count, so the always-
  // mounted header doesn't pull the entire job list (~118 KB) on every route to
  // derive one integer. See registry.countActiveRuns.
  api.registerGatewayMethod("job.stats", async ({ respond }: any) => {
    try {
      respond(true, { runsActive: countActiveRuns() });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to get job stats" });
    }
  });

  api.registerGatewayMethod("job.clear", async ({ client, respond }: any) => {
    if (refuseNonOwnerJobMutation(client, respond)) {
      return;
    }
    try {
      const jobs = await listJobs();
      const result = await clearJobs();
      for (const job of jobs) {
        emitJobDeleted(job.id, { action: "clear" });
      }
      respond(true, result);
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to clear jobs" });
    }
  });

  // The operator-facing delete. This is the path the UI's Delete Job button
  // takes, so it carries the same guards as the `job_delete` tool -- #642 found
  // it carrying none of them: it deleted a job with a live run, silently, and
  // returned a bare boolean. The lesson from its sibling #635/#636 pair is that
  // whatever a delete must ALWAYS do belongs beside the rows (see `deleteJob`);
  // what remains here is the part that is a POLICY about who may delete what,
  // and that has to agree between the two callers rather than exist in one.
  api.registerGatewayMethod("job.delete", async ({ params, client, respond }: any) => {
    if (refuseNonOwnerJobMutation(client, respond)) {
      return;
    }
    const { jobId, reason } = params as { jobId?: string; reason?: string };
    if (!jobId) {
      respond(true, { ok: false, error: "invalid", message: "jobId is required." });
      return;
    }
    // A reason before anything is read or written, so the audit line exists even
    // for a delete that is then refused.
    if (typeof reason !== "string" || !reason.trim()) {
      respond(true, {
        ok: false,
        error: "reason_required",
        message: "A reason is required so the deletion can be audited later. Nothing was deleted.",
      });
      return;
    }
    try {
      const job = await getJob(jobId);
      if (!job) {
        respond(true, { ok: false, error: "not_found", message: `No job ${jobId}.` });
        return;
      }
      if (job.status === "active") {
        // Name the run. "The job is active" sends an operator looking; the run
        // id tells them what to cancel. #637 made cancel safe to reach for.
        const activeRuns = (await listRuns(jobId)).filter((run) => run.status === "active").map((run) => run.id);
        respond(true, {
          ok: false,
          error: "job_active",
          jobStatus: job.status,
          activeRuns,
          message: activeRuns.length
            ? `Job "${job.title}" still has ${activeRuns.length === 1 ? "an active run" : "active runs"}: ${activeRuns.join(", ")}. Cancel the job first, then delete it.`
            : `Job "${job.title}" is still active. Cancel or close it first, then delete it.`,
        });
        return;
      }
      const result = await deleteJob(jobId);
      log.info({ evt: "job-deleted", job: jobId, by: "rpc", reason: reason.slice(0, 200) }, job.title);
      // `deleted` stays for existing readers; `ok` is the discriminator the UI
      // uses for close and run-delete, so all three refusals read the same way.
      respond(true, { ok: result.deleted, ...result });
    } catch (err: any) {
      respond(true, { ok: false, error: "delete_failed", message: err?.message ?? "Failed to delete job" });
    }
  });

  api.registerGatewayMethod("job.runDelete", async ({ params, client, respond }: any) => {
    if (refuseNonOwnerJobMutation(client, respond)) {
      return;
    }
    const { jobId, runId } = params as { jobId: string; runId: string };
    if (!jobId || !runId) {
      respond(true, { ok: false, error: "invalid", message: "jobId and runId are required." });
      return;
    }
    try {
      // Refuse if a task in this run is still live -- deleting it would orphan an
      // active worker/planner session. Queued (pending/approved) and terminal
      // tasks are fine to remove; the operator must cancel or let a running task
      // finish first.
      const tasks = await listTasks(jobId);
      const live = tasks.filter((t) => t.runId === runId && (t.status === "claimed" || t.status === "planning"));
      if (live.length > 0) {
        respond(true, {
          ok: false,
          error: "run_busy",
          message:
            `This run has ${live.length} task(s) still running (${live
              .slice(0, 3)
              .map((t) => t.title)
              .join(", ")}${live.length > 3 ? ", ..." : ""}). ` +
            `Cancel them or let them finish before deleting the run.`,
        });
        return;
      }
      const result = await deleteRun(jobId, runId);
      if (!result.deleted) {
        respond(true, { ok: false, error: "not_found", message: `Run ${runId} not found on job ${jobId}.` });
        return;
      }
      respond(true, { ok: true, jobId, runId });
    } catch (err: any) {
      respond(true, { ok: false, error: "delete_failed", message: err?.message ?? "Failed to delete run" });
    }
  });

  api.registerGatewayMethod("job.close", async ({ params, client, respond }: any) => {
    if (refuseNonOwnerJobMutation(client, respond)) {
      return;
    }
    const { jobId } = params as { jobId: string };
    if (!jobId) {
      respond(false, { error: "missing jobId" });
      return;
    }
    try {
      const job = await getJob(jobId);
      if (!job) {
        respond(false, { error: "not_found" });
        return;
      }
      if (job.status !== "active") {
        respond(false, { error: "invalid_status", message: `Job is already ${job.status}` });
        return;
      }
      // Operator-driven close from the UI must always succeed. Mirror the
      // job_close tool's clear-flags behaviour AND end any in-flight runs so
      // the close isn't refused by an active run (the previous "active_runs"
      // refusal showed up as a silently-failing button in JobDotsMenu --
      // user-reported, 2026-06-20). Planned / pending runs get marked done
      // with a "skipped" summary; active runs get marked failed with a
      // "closed by operator" reason. Workers tied to those runs stop on the
      // next task_log / heartbeat via the orchestrator's stale-run path.
      const nowIso = new Date().toISOString();
      const runs = await listRuns(jobId);
      for (const run of runs) {
        if (run.status === "planned" || run.status === "pending") {
          await updateRun(run.id, { status: "done", summary: "Skipped -- job closed before this run started." });
        } else if (run.status === "active") {
          await updateRun(run.id, { status: "failed", summary: "Closed by operator while still active." });
        }
      }
      job.status = "completed";
      // Clear the operator-attention flags (they outrank wire status in the UI,
      // so a closed job keeps showing "Needs attention" otherwise). Shared
      // helper -- this RPC was previously a hand-copied duplicate of the tool.
      job.orchestrator = clearOperatorAttention(job.orchestrator);
      job.updatedAt = nowIso;
      await saveJob(job);
      emitJobUpdated(jobId, { field: "status", status: "completed" });
      await withdrawJobInboxEntrySafely(jobId, "job_closed");
      respond(true, { ok: true, status: "completed" });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to close job" });
    }
  });

  // Stop and Resume on the job page, the operator's half of `job_cancel` and
  // `job_resume`. Both call the same jobs-domain function the tool calls -- the
  // rules about what cancelling writes, and what resume refuses, are not the
  // kind of thing that survives being written twice.
  //
  // The delivery surfaces are the ones core-tools-install wires the tools with,
  // so an operator stop reaches the coordinator and the workers exactly as an
  // agent-driven one does. Both are lazy: nothing touches `api.runtime` until a
  // cancellation actually has somewhere to send a stop.
  const cancellationDeliver: SessionInputDeliver = (deliveryParams) =>
    api.runtime.sessionInput.deliver(deliveryParams as never) as never;
  const cancellationSubagentRun = (runParams: {
    sessionKey: string;
    message: string;
    deliver: boolean;
    idempotencyKey?: string;
  }) => api.runtime.subagent.run(runParams);

  api.registerGatewayMethod("job.cancel", async ({ params, client, respond }: any) => {
    if (refuseNonOwnerJobMutation(client, respond)) {
      return;
    }
    const { jobId, reason } = params as { jobId: string; reason?: string };
    if (!jobId) {
      respond(false, { error: "missing jobId" });
      return;
    }
    try {
      const outcome = await cancelJob({
        jobId,
        // The tool refuses a blank reason because an agent has one and should
        // say it. An operator pressing Stop has already said it by pressing
        // Stop, so the button supplies the note rather than being refused for
        // not typing one; the UI's own reason wins when it sends one.
        reason: typeof reason === "string" && reason.trim() ? reason : "Stopped by the operator.",
        // No caller session -- the job page is not a chat -- but that is not
        // the same as an unknown caller, which is what the worker was being
        // told. `callerSessionKey` stays empty so the activity row keeps an
        // honest (absent) session; the label carries the identity instead.
        callerLabel: operatorCallerLabel(client),
        cancellationDeliver,
        subagentRun: cancellationSubagentRun,
      });
      if (outcome.status === "error") {
        respond(false, { error: outcome.error, message: outcome.message });
        return;
      }
      emitJobUpdated(jobId, { field: "status", status: "cancelled" });
      // `cancellation: "requested"` rides along deliberately: this returns
      // BEFORE the workers have stopped, so a caller that reports "stopped" on
      // the strength of `ok` is wrong and the payload says so.
      respond(true, { ...outcome, ok: true, status: "cancelled" });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to cancel job" });
    }
  });

  api.registerGatewayMethod("job.resume", async ({ params, client, respond }: any) => {
    if (refuseNonOwnerJobMutation(client, respond)) {
      return;
    }
    const { jobId, reason } = params as { jobId: string; reason?: string };
    if (!jobId) {
      respond(false, { error: "missing jobId" });
      return;
    }
    try {
      const outcome = await rearmJobForResume({
        jobId,
        reason: typeof reason === "string" && reason.trim() ? reason : "Resumed by the operator.",
        // No caller session: the job page is not a chat, so the job keeps
        // whatever operator session it already talks to (#525).
        dispatchResume: async (id: string) => {
          // The same funnel as the orchestrator timer and job.healthCheck, so
          // the resume cap, load governor and provider-capacity holds all still
          // apply to an operator-initiated resume.
          const job = await getJob(id);
          if (!job) {
            return false;
          }
          return await resumeJob(job, (p) => api.runtime.subagent.run(p), createTaggedLogger(api.logger, "job-resume"));
        },
      });
      if (outcome.status === "error") {
        respond(false, { error: outcome.error, message: outcome.message });
        return;
      }
      emitJobUpdated(jobId, { field: "status", status: "active" });
      respond(true, { ...outcome, ok: true, status: "active" });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to resume job" });
    }
  });

  api.registerGatewayMethod("job.workspaces.update", async ({ params, client, respond }: any) => {
    if (refuseNonOwnerJobMutation(client, respond)) {
      return;
    }
    const { jobId, workspaces } = params as { jobId: string; workspaces: WorkspaceRef[] };
    if (!jobId) {
      respond(false, { error: "missing jobId" });
      return;
    }
    if (!Array.isArray(workspaces)) {
      respond(false, { error: "invalid_workspaces" });
      return;
    }
    // The same hole `job_create` had, on the other writer of the same field.
    // An entry carrying only a `workspaceId` has no `provider`, so it missed
    // the local branch below and was stored verbatim: the update read as
    // applied and every later reader -- the plan file, the before_prompt_build
    // hook, the Flowdown build gate -- failed on it minutes afterwards. Shape
    // is checked by the one authority, before any side effect.
    const workspaceProblems = findWorkspaceRefInputProblems(workspaces);
    if (workspaceProblems.length > 0) {
      respond(false, {
        error: "workspace_ref_invalid",
        message:
          "Every entry in `workspaces` needs `provider` and `uri`: " +
          workspaceProblems.map((problem) => `workspaces[${problem.index}] ${problem.message}`).join("; ") +
          ". The job's workspaces were not changed.",
        problems: workspaceProblems,
      });
      return;
    }
    try {
      const job = await getJob(jobId);
      if (!job) {
        respond(false, { error: "not_found" });
        return;
      }
      const resolvedWorkspaces: WorkspaceRef[] = [];
      for (const workspace of workspaces) {
        if (workspace.provider !== "local") {
          resolvedWorkspaces.push(workspace);
          continue;
        }

        let workspaceId = workspace.workspaceId;
        if (!workspaceId) {
          const directMatch = await workspaceFindByLocalPath(workspace.uri);
          if (directMatch) {
            workspaceId = directMatch.id;
          } else {
            const existingMatch = (job.workspaces ?? []).find(
              (candidate) =>
                candidate.provider === "local" &&
                candidate.workspaceId &&
                normaliseLocalPath(candidate.uri) === normaliseLocalPath(workspace.uri),
            );
            if (existingMatch?.workspaceId) {
              workspaceId = existingMatch.workspaceId;
            } else {
              const namedWorkspace = await ensureNamedWorkspaceForLocalPath({
                localPath: workspace.uri,
                name: workspace.label?.trim() || job.title,
                description: `Workspace for job "${job.title}"`,
                isManual: false,
              });
              workspaceId = namedWorkspace.id;
            }
          }
        }

        resolvedWorkspaces.push({ ...workspace, workspaceId });
      }

      job.workspaces = resolvedWorkspaces;
      job.updatedAt = new Date().toISOString();
      if ((await saveJob(job)) === false) {
        respond(false, { error: "invalid_status", message: "Job has ended; workspaces were not changed." });
        return;
      }
      emitJobUpdated(jobId, { field: "workspaces" });
      respond(true, { ok: true, workspaces: job.workspaces });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to update job workspaces" });
    }
  });

  api.registerGatewayMethod("job.get", async ({ params, respond }: any) => {
    const { jobId } = params as { jobId: string };
    const job = await getJob(jobId);
    if (!job) {
      respond(false, { error: "not_found" });
      return;
    }
    await ensureJobWorkspace(job);

    const tasks = await listTasks(jobId);
    const messages = await listMessages(jobId);
    const runs = await listRuns(jobId);
    await backfillRunSessionKeys(job, runs);
    const reconciledRuns = orderJobRuns(job, runs);
    job.runs = reconciledRuns.map((run) => run.id);
    const orderedRuns = reconciledRuns.map((run) => ({
      ...run,
      status: deriveRunStatus(run, tasks),
    }));

    const SKIP_AGENTS = new Set(["coordinator", "unknown"]);
    job.agents = [...new Set(tasks.map((t) => t.assignedTo).filter((a): a is string => !!a && !SKIP_AGENTS.has(a)))];

    respond(true, { job, tasks, messages: messages.slice(-50), runs: orderedRuns });
  });

  api.registerGatewayMethod("job.runs", async ({ params, respond }: any) => {
    const { jobId } = params as { jobId: string };
    const job = await getJob(jobId);
    if (!job) {
      respond(false, { error: "not_found" });
      return;
    }

    const tasks = await listTasks(jobId);
    const runs = await listRuns(jobId);
    await backfillRunSessionKeys(job, runs);
    const orderedRuns = orderJobRuns(job, runs).map((run) => ({
      ...run,
      status: deriveRunStatus(run, tasks),
    }));

    respond(true, orderedRuns);
  });

  api.registerGatewayMethod("job.runStart", async ({ params, client, respond }: any) => {
    if (refuseNonOwnerJobMutation(client, respond)) {
      return;
    }
    const { jobId, runId, strategy } = params as { jobId: string; runId: string; strategy?: string };
    const job = await getJob(jobId);
    if (!job) {
      respond(false, { error: "not_found" });
      return;
    }
    await ensureJobWorkspace(job);

    const runs = await listRuns(jobId);
    const run = runs.find((candidate) => candidate.id === runId);
    if (!run) {
      respond(false, { error: "not_found", message: `Run ${runId} not found.` });
      return;
    }

    if (run.status === "done" || run.status === "failed" || run.status === "cancelled") {
      respond(false, { error: "invalid_status", message: `Run ${runId} is ${run.status}.` });
      return;
    }

    const runsById = new Map<string, Run>(runs.map((candidate) => [candidate.id, candidate]));
    const unresolvedDeps = run.dependsOn.filter((depId) => runsById.get(depId)?.status !== "done");
    if (unresolvedDeps.length > 0) {
      respond(false, {
        error: "dependencies_blocked",
        message: "Run dependencies are not completed.",
        waitingOn: unresolvedDeps,
      });
      return;
    }

    const sessionKey = makeCoordinationSessionKey(job.team.coordinator.agentId, jobId, run.id);
    // File the coordinator's chat under the job's project before the dashboard sends its first turn, so the turn
    // pays from that project's pool. A project that cannot be read refuses the start rather than paying elsewhere.
    try {
      fileCoordinatorSessionInJobProject(jobId, sessionKey);
    } catch (error: unknown) {
      refuseJobProjectUnavailable(respond, jobId, error);
      return;
    }
    await updateRun(run.id, { status: "active", coordinatorSessionKey: sessionKey });

    // Short first message for the new coordinator chat. The full protocol is
    // injected server-side via the before_prompt_build hook.
    const prompt = [
      `Coordinate job "${job.title}".`,
      `Job ID: ${jobId}`,
      `Run ID: ${run.id}`,
      `Strategy: ${strategy ?? "captain"}`,
      `Instruction: ${run.instruction}`,
    ].join("\n");
    respond(true, {
      coordinatorAgentId: job.team.coordinator.agentId,
      prompt,
      sessionKey,
      coordinationSessionKey: sessionKey,
      runId: run.id,
    });
  });

  api.registerGatewayMethod("job.workspace.list", async ({ params, respond }: any) => {
    const { jobId, path, includeHidden, workspaceIndex, workspaceLabel } = params as {
      jobId: string;
      path?: string;
      includeHidden?: boolean;
      workspaceIndex?: number;
      workspaceLabel?: string;
    };

    const job = await getJob(jobId);
    if (!job) {
      respond(false, { error: "not_found", message: `Job ${jobId} not found.` });
      return;
    }

    try {
      const { workspace } = await ensureJobWorkspaceSelection(job, { workspaceIndex, workspaceLabel });
      const result = await listWorkspaceDirectory(workspace, path, includeHidden === true, {
        enforcePhysicalContainment: true,
      });
      respond(true, result);
    } catch (error) {
      respond(false, { error: "workspace_error", message: workspaceErrorMessage(error) });
    }
  });

  api.registerGatewayMethod("job.workspace.search", async ({ params, respond }: any) => {
    const { jobId, query, path, limit, workspaceIndex, workspaceLabel } = params as {
      jobId: string;
      query: string;
      path?: string;
      limit?: number;
      workspaceIndex?: number;
      workspaceLabel?: string;
    };

    const job = await getJob(jobId);
    if (!job) {
      respond(false, { error: "not_found", message: `Job ${jobId} not found.` });
      return;
    }

    try {
      const { workspace } = await ensureJobWorkspaceSelection(job, { workspaceIndex, workspaceLabel });
      const result = await searchWorkspace(workspace, query, path, limit ?? 100, {
        enforcePhysicalContainment: true,
      });
      respond(true, result);
    } catch (error) {
      respond(false, { error: "workspace_error", message: workspaceErrorMessage(error) });
    }
  });

  api.registerGatewayMethod("job.workspace.download", async ({ params, respond }: any) => {
    const { jobId, path, workspaceIndex, workspaceLabel } = params as {
      jobId: string;
      path: string;
      workspaceIndex?: number;
      workspaceLabel?: string;
    };

    const job = await getJob(jobId);
    if (!job) {
      respond(false, { error: "not_found", message: `Job ${jobId} not found.` });
      return;
    }

    try {
      const { workspace } = await ensureJobWorkspaceSelection(job, { workspaceIndex, workspaceLabel });
      const result = await readWorkspaceFileForDownload(workspace, path, { enforcePhysicalContainment: true });
      respond(true, result);
    } catch (error) {
      respond(false, { error: "workspace_error", message: workspaceErrorMessage(error) });
    }
  });

  api.registerGatewayMethod("job.workspace.upload", async ({ params, client, respond }: any) => {
    if (refuseNonOwnerJobMutation(client, respond)) {
      return;
    }
    const { jobId, path, contentBase64, overwrite, workspaceIndex, workspaceLabel } = params as {
      jobId: string;
      path: string;
      contentBase64: string;
      overwrite?: boolean;
      workspaceIndex?: number;
      workspaceLabel?: string;
    };

    const job = await getJob(jobId);
    if (!job) {
      respond(false, { error: "not_found", message: `Job ${jobId} not found.` });
      return;
    }

    try {
      const { workspace } = await ensureJobWorkspaceSelection(job, { workspaceIndex, workspaceLabel });
      const result = await writeWorkspaceFileFromBase64(
        workspace,
        path,
        contentBase64,
        overwrite !== false,
        revalidateWorkspaceCommit,
      );
      if (workspace.provider === "local") {
        const workspaceId = await findOwningWorkspaceIdForLocalPath(workspace.uri);
        if (workspaceId) {
          emitWorkspaceFilesUpdated(workspaceId, { action: "upload", origin: "user", path });
          try {
            maybeRecordUpload({
              workspaceId,
              workspaceRoot: workspace.uri,
              path,
              sizeBytes: base64ByteLength(contentBase64),
            });
          } catch {
            /* best-effort -- never break the upload */
          }
        }
      }
      respond(true, result);
    } catch (error) {
      respond(false, { error: "workspace_error", message: workspaceErrorMessage(error) });
    }
  });

  // --- Job tasks & activities ---

  api.registerGatewayMethod("job.tasks", async ({ params, respond }: any) => {
    const { jobId } = params as { jobId: string };
    const tasks = await listTasks(jobId);
    respond(true, tasks);
  });

  api.registerGatewayMethod("agent.tasks", async ({ params, respond }: any) => {
    const { agentId, offset, limit } = params as { agentId: string; offset?: number; limit?: number };
    const result = await listTasksByAgent({ agentId, offset, limit });
    respond(true, result);
  });

  api.registerGatewayMethod("job.messages", async ({ params, respond }: any) => {
    const { jobId, limit } = params as { jobId: string; limit?: number };
    const msgs = await listMessages(jobId);
    respond(true, msgs.slice(-(limit ?? 50)));
  });

  api.registerGatewayMethod("job.activities", async ({ params, respond }: any) => {
    const { jobId, taskId, limit } = params as { jobId: string; taskId?: string; limit?: number };
    let activities = await listActivities(jobId);
    if (taskId) {
      activities = activities.filter((activity) => activity.taskId === taskId);
    }
    respond(true, activities.slice(-(limit ?? 100)));
  });

  // Sessions for a single run within a job: coordinator pinned first, then
  // one row per (workerSessionKey, taskId) pair for tasks belonging to that
  // run. Backs the Team tab in the job UI (left rail + chat). Scoped to a
  // run so a job with retries / re-runs doesn't mix sessions from
  // different runs in one sidebar.
  api.registerGatewayMethod("job.sessions", async ({ params, respond }: any) => {
    const { jobId, runId } = params as { jobId: string; runId: string };
    if (!runId) {
      respond(false, { error: "missing_param", message: "runId required" });
      return;
    }
    const sessions = await listJobSessions(jobId, runId);
    respond(true, sessions);
  });

  api.registerGatewayMethod("job.taskDetail", async ({ params, respond }: any) => {
    const { jobId, taskId } = params as { jobId: string; taskId: string };
    const tasks = await listTasks(jobId);
    const task = tasks.find((candidate) => candidate.id === taskId);
    if (!task) {
      respond(false, { error: "not_found" });
      return;
    }

    const activities = (await listActivities(jobId)).filter((activity) => activity.taskId === taskId);
    respond(true, { task, activities });
  });

  api.registerGatewayMethod("job.approvePlan", async ({ params, client, respond }: any) => {
    if (refuseNonOwnerJobMutation(client, respond)) {
      return;
    }
    const { taskId, jobId, notes } = params as { taskId: string; jobId: string; notes?: string };
    const tasks = await listTasks(jobId);
    const task = tasks.find((candidate) => candidate.id === taskId);
    if (!task || task.status !== "planning") {
      respond(false, { error: "invalid", message: "Task not found or not in planning status." });
      return;
    }

    task.status = "approved";
    task.planApprovedBy = "operator";
    await saveTasks(jobId, tasks);
    await appendActivity(jobId, buildActivity(jobId, taskId, "plan_approved", "operator", task.title));

    if (notes && task.assignedTo) {
      const msg = {
        id: randomUUID(),
        jobId,
        fromAgentId: "operator",
        toAgentId: task.assignedTo,
        subject: `Plan approved: ${task.title}`,
        body: `Your plan has been approved by the operator.\n\nNotes: ${notes}`,
        sentAt: new Date().toISOString(),
        readBy: [] as string[],
      };

      const msgs = await listMessages(jobId);
      msgs.push(msg);
      await saveMessages(jobId, msgs);
    }

    respond(true, { approved: true, taskId });
  });

  api.registerGatewayMethod("job.rejectPlan", async ({ params, client, respond }: any) => {
    if (refuseNonOwnerJobMutation(client, respond)) {
      return;
    }
    const { taskId, jobId, reason } = params as { taskId: string; jobId: string; reason: string };
    const tasks = await listTasks(jobId);
    const task = tasks.find((candidate) => candidate.id === taskId);
    if (!task || task.status !== "planning") {
      respond(false, { error: "invalid", message: "Task not found or not in planning status." });
      return;
    }

    const submitter = task.assignedTo;
    task.status = "pending";
    task.plan = undefined;
    task.assignedTo = undefined;
    await saveTasks(jobId, tasks);
    await appendActivity(jobId, buildActivity(jobId, taskId, "plan_rejected", "operator", reason.slice(0, 120)));

    if (submitter) {
      const msg = {
        id: randomUUID(),
        jobId,
        fromAgentId: "operator",
        toAgentId: submitter,
        subject: `Plan rejected: ${task.title}`,
        body: `Your plan was rejected by the operator.\n\nReason: ${reason}`,
        sentAt: new Date().toISOString(),
        readBy: [] as string[],
      };

      const msgs = await listMessages(jobId);
      msgs.push(msg);
      await saveMessages(jobId, msgs);
    }

    respond(true, { rejected: true, taskId });
  });

  api.registerGatewayMethod("job.retryTask", async ({ params, client, respond }: any) => {
    if (refuseNonOwnerJobMutation(client, respond)) {
      return;
    }
    const { taskId, jobId, reason } = params as { taskId: string; jobId: string; reason?: string };
    const tasks = await listTasks(jobId);
    const task = tasks.find((candidate) => candidate.id === taskId);
    if (!task) {
      respond(false, { error: "not_found", message: `Task ${taskId} not found.` });
      return;
    }

    if (task.status === "done" || task.status === "cancelled") {
      respond(false, { error: "invalid", message: `Cannot retry a ${task.status} task.` });
      return;
    }

    const failureResult = task.result;
    const previousAssignee = task.assignedTo;

    const hadApprovedPlan = task.plan && task.planApprovedBy;
    task.status = hadApprovedPlan ? "approved" : "pending";
    task.assignedTo = undefined;
    task.claimedAt = undefined;
    task.completedAt = undefined;
    task.sessionKey = undefined;
    task.result = undefined;

    await saveTasks(jobId, tasks);
    await appendActivity(jobId, buildActivity(jobId, taskId, "escalated", "operator", reason ?? "Escalated from UI"));

    const job = await getJob(jobId);
    if (job) {
      const msg = {
        id: randomUUID(),
        jobId,
        fromAgentId: "operator",
        toAgentId: job.team.coordinator.agentId,
        subject: `Escalated: ${task.title}`,
        body: [
          `Task "${task.title}" (${taskId}) has been escalated for re-evaluation.`,
          reason ? `Reason: ${reason}` : "",
          failureResult ? `Previous result: ${failureResult}` : "",
          previousAssignee ? `Previously assigned to: ${previousAssignee}` : "",
          `The task is now ${task.status} and ready to be re-assigned.`,
        ]
          .filter(Boolean)
          .join("\n\n"),
        sentAt: new Date().toISOString(),
        readBy: [] as string[],
      };

      const msgs = await listMessages(jobId);
      msgs.push(msg);
      await saveMessages(jobId, msgs);
    }

    const pendingTasks = tasks.filter((candidate) => ["pending", "approved"].includes(candidate.status));
    if (job) {
      await ensureJobWorkspace(job);
    }
    const resumePrompt = job ? await buildJobResumePrompt(job, pendingTasks) : undefined;

    let sessionKey: string | undefined;
    if (job) {
      sessionKey = makeCoordinationSessionKey(job.team.coordinator.agentId, jobId, task.runId);
    }

    respond(true, {
      retried: true,
      taskId,
      newStatus: task.status,
      coordinatorAgentId: job?.team.coordinator.agentId,
      resumePrompt,
      sessionKey,
    });
  });

  api.registerGatewayMethod("job.operatorInbox", async ({ params, client, respond }: any) => {
    if (refuseNonOwnerJobMutation(client, respond)) {
      return;
    }
    const {
      limit = 50,
      offset = 0,
      includeRead = false,
      onlyInputNeeded = true,
      toOperatorOnly = true,
      onlyTaskFailureAlerts = false,
      preview = true,
      projectId,
    } = (params ?? {}) as {
      limit?: number;
      offset?: number;
      includeRead?: boolean;
      onlyInputNeeded?: boolean;
      toOperatorOnly?: boolean;
      onlyTaskFailureAlerts?: boolean;
      preview?: boolean;
      projectId?: string;
    };
    const jobs = filterOperatorInboxJobsByProject(await listJobs(), projectId);
    const allOperatorMessages: MailboxMessage[] = [];
    const projectIdsByJob = projectIdsForJobNotifications(jobs.map((job) => job.id));

    for (const job of jobs) {
      const msgs = await listMessages(job.id);
      const operatorMsgs = msgs.filter((msg) => {
        if (toOperatorOnly && msg.toAgentId !== "operator") {
          return false;
        }
        if (!includeRead) {
          if (msg.toAgentId !== "operator") {
            return false;
          }
          if (msg.readBy.includes("operator")) {
            return false;
          }
        }
        if (onlyInputNeeded && msg.toAgentId === "operator" && msg.inputNeeded !== true) {
          return false;
        }
        if (onlyTaskFailureAlerts && msg.alertKind !== "task_failure") {
          return false;
        }
        return true;
      });
      allOperatorMessages.push(...operatorMsgs);
    }

    allOperatorMessages.sort((a, b) => b.sentAt.localeCompare(a.sentAt));
    const safeOffset = Math.max(0, offset);
    const safeLimit = Math.max(1, limit);
    // Project the returned page to slim alerts. `preview: false` (Messages page)
    // keeps the full body for client-side fuzzy search; everyone else gets just
    // the preview + navigation hints.
    const page = allOperatorMessages
      .slice(safeOffset, safeOffset + safeLimit)
      .map((msg) => toMailboxAlert(msg, !preview, projectIdsByJob.get(msg.jobId)));
    respond(true, {
      messages: page,
      total: allOperatorMessages.length,
      offset: safeOffset,
      limit: safeLimit,
    });
  });

  api.registerGatewayMethod("job.operatorMarkRead", async ({ params, client, respond }: any) => {
    if (refuseNonOwnerJobMutation(client, respond)) {
      return;
    }
    const { messageIds } = params as { messageIds: string[] };
    const jobs = await listJobs();

    let marked = 0;
    for (const job of jobs) {
      const msgs = await listMessages(job.id);
      let changed = false;
      for (const msg of msgs) {
        if (messageIds.includes(msg.id) && !msg.readBy.includes("operator")) {
          msg.readBy.push("operator");
          changed = true;
          marked += 1;
        }
      }

      if (changed) {
        await saveMessages(job.id, msgs);
      }
    }

    respond(true, { marked });
  });

  api.registerGatewayMethod("job.run", async ({ params, client, respond }: any) => {
    if (refuseNonOwnerJobMutation(client, respond)) {
      return;
    }
    const { jobId, task, strategy } = params as { jobId: string; task: string; strategy?: string };
    const job = await getJob(jobId);
    if (!job) {
      respond(false, { error: "not_found" });
      return;
    }
    await ensureJobWorkspace(job);
    const coordinatorAgentId = job.team.coordinator.agentId;

    // Lock: dedup check + create/reuse is a read-modify-write cycle
    let started: { run: Run; sessionKey: string };
    try {
      started = await startRunUnderLock();
    } catch (error: unknown) {
      refuseJobProjectUnavailable(respond, jobId, error);
      return;
    }
    const { run, sessionKey } = started;

    async function startRunUnderLock(): Promise<{ run: Run; sessionKey: string }> {
      return await withJobLock(jobId, async () => {
        const runs = await listRuns(jobId);

        // Dedup: if a run with the same instruction was created in the last 60s, reuse it
        const recent = runs.find(
          (r) => r.instruction === task && Date.now() - new Date(r.createdAt).getTime() < 60_000,
        );

        let run: Run;
        if (recent) {
          run = recent;
          const sk = makeCoordinationSessionKey(coordinatorAgentId, jobId, run.id);
          fileCoordinatorSessionInJobProject(jobId, sk);
          const needsUpdate = run.status === "planned" || run.status === "pending" || run.coordinatorSessionKey !== sk;
          if (needsUpdate) {
            await updateRun(run.id, { status: "active", coordinatorSessionKey: sk });
            run.status = "active";
            run.coordinatorSessionKey = sk;
          }
        } else {
          run = {
            id: randomUUID(),
            jobId,
            instruction: task,
            createdAt: new Date().toISOString(),
            status: "active",
            tasks: [],
            dependsOn: [],
            plan: undefined,
            summary: undefined,
            order: runs.length,
            coordinatorSessionKey: undefined,
          };
          const sk = makeCoordinationSessionKey(coordinatorAgentId, jobId, run.id);
          // Before the run is recorded: a project that cannot be read leaves no run behind.
          fileCoordinatorSessionInJobProject(jobId, sk);
          run.coordinatorSessionKey = sk;
          await insertRun(run);
          await appendJobRunId(jobId, run.id);
        }

        return { run, sessionKey: run.coordinatorSessionKey! };
      });
    }

    // Short first message for the new coordinator chat. The full protocol is
    // injected server-side via the before_prompt_build hook.
    const prompt = [
      `Coordinate job "${job.title}".`,
      `Job ID: ${jobId}`,
      `Run ID: ${run.id}`,
      `Strategy: ${strategy ?? "captain"}`,
      `Instruction: ${task}`,
    ].join("\n");
    respond(true, {
      coordinatorAgentId: job.team.coordinator.agentId,
      prompt,
      sessionKey,
      coordinationSessionKey: sessionKey,
      runId: run.id,
    });
  });

  // Operator-driven "add a task / revise" from the Team UI. Adds a task to an
  // existing run (or the latest run if runId is omitted) and -- via the task_add
  // tool's reactivation -- re-opens a finished run + completed job so the
  // coordinator continues in the SAME run instead of forcing a new run. Passing
  // no session key makes authoriseRunMutation fall open (gateway-internal callers
  // are trusted), so the operator may add to a completed run whose old
  // coordinator session no longer matches.
  api.registerGatewayMethod("job.taskAdd", async ({ params, client, respond }: any) => {
    if (refuseNonOwnerJobMutation(client, respond)) {
      return;
    }
    const { jobId, runId, title, description } = params as {
      jobId: string;
      runId?: string;
      title: string;
      description: string;
    };
    if (!jobId || !title?.trim() || !description?.trim()) {
      respond(false, { error: "invalid", message: "jobId, title and description are required." });
      return;
    }
    const tool = createTaskAddTool("operator", undefined);
    const out = await tool.execute("job.taskAdd", { jobId, runId, title, description });
    let parsed: any = {};
    try {
      parsed = JSON.parse(out.content?.[0]?.text ?? "{}");
    } catch {
      /* leave {} */
    }
    if (parsed?.error) {
      respond(false, parsed);
      return;
    }
    // The task_add tool returns the created task (which carries its runId) and has
    // already re-opened the run + job. Build a resume prompt + the run's
    // deterministic coordinator session key so the UI fires the coordinator
    // immediately (resuming the SAME session that ran the original work, with full
    // context) rather than waiting for the orchestrator's idle-coordinator tick.
    const task = parsed;
    const taskRunId: string | undefined = task?.runId ?? runId ?? undefined;
    const job = await getJob(jobId);
    let coordinatorAgentId: string | undefined;
    let resumePrompt: string | undefined;
    let sessionKey: string | undefined;
    if (job && taskRunId) {
      await ensureJobWorkspace(job);
      const allTasks = await listTasks(jobId);
      const pendingTasks = allTasks.filter((t) => ["pending", "approved"].includes(t.status));
      coordinatorAgentId = job.team.coordinator.agentId;
      sessionKey = makeCoordinationSessionKey(coordinatorAgentId, jobId, taskRunId);
      resumePrompt = await buildJobResumePrompt(job, pendingTasks);
    }
    respond(true, { task, runId: taskRunId ?? null, coordinatorAgentId, resumePrompt, sessionKey });
  });

  api.registerGatewayMethod("job.usage", async ({ params, respond }: any) => {
    try {
      const { since, until } = (params ?? {}) as { since?: string; until?: string };

      const db = getDb();

      // Build WHERE clause for date filtering
      const conditions: string[] = [];
      const bindings: unknown[] = [];
      if (since) {
        conditions.push("createdAt >= ?");
        bindings.push(since);
      }
      if (until) {
        conditions.push("createdAt <= ?");
        bindings.push(until);
      }
      const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

      // Jobs in range
      const jobRows = db
        .prepare(`SELECT id, title, status, createdAt, createdByAgent FROM jobs ${where} ORDER BY createdAt ASC`)
        .all(...sqlParams(...bindings)) as Array<Record<string, unknown>>;

      // Tasks -- filter by date window using createdAt
      const taskConditions: string[] = [];
      const taskBindings: unknown[] = [];
      if (since) {
        taskConditions.push("createdAt >= ?");
        taskBindings.push(since);
      }
      if (until) {
        taskConditions.push("createdAt <= ?");
        taskBindings.push(until);
      }
      const taskWhere = taskConditions.length > 0 ? `WHERE ${taskConditions.join(" AND ")}` : "";
      const taskRows = db
        .prepare(
          `SELECT id, jobId, status, assignedTo, createdAt, completedAt FROM tasks ${taskWhere} ORDER BY createdAt ASC`,
        )
        .all(...sqlParams(...taskBindings)) as Array<Record<string, unknown>>;

      // Activities in range -- for timeline
      const activityBindings: unknown[] = [];
      const activityConditions: string[] = [];
      if (since) {
        activityConditions.push("timestamp >= ?");
        activityBindings.push(since);
      }
      if (until) {
        activityConditions.push("timestamp <= ?");
        activityBindings.push(until);
      }
      const activityWhere = activityConditions.length > 0 ? `WHERE ${activityConditions.join(" AND ")}` : "";
      const activityRows = db
        .prepare(`SELECT kind, agent, timestamp FROM activities ${activityWhere} ORDER BY timestamp ASC`)
        .all(...sqlParams(...activityBindings)) as Array<Record<string, unknown>>;

      // --- Daily buckets (for chart) ---
      const dayMap = new Map<string, { jobs: number; tasks: number; activity: number }>();

      const dayKey = (ts: string): string | null => {
        const d = new Date(ts);
        if (Number.isNaN(d.getTime())) {
          return null;
        }
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      };

      const ensureDay = (key: string) => {
        if (!dayMap.has(key)) {
          dayMap.set(key, { jobs: 0, tasks: 0, activity: 0 });
        }
        return dayMap.get(key)!;
      };

      for (const row of jobRows) {
        const key = dayKey(row.createdAt as string);
        if (key) {
          ensureDay(key).jobs++;
        }
      }
      for (const row of taskRows) {
        const ts = (row.completedAt as string) || (row.createdAt as string);
        const key = dayKey(ts);
        if (key) {
          ensureDay(key).tasks++;
        }
      }
      for (const row of activityRows) {
        const key = dayKey(row.timestamp as string);
        if (key) {
          ensureDay(key).activity++;
        }
      }

      const chartData = Array.from(dayMap.entries())
        .toSorted(([a], [b]) => a.localeCompare(b))
        .map(([date, counts]) => ({ date, ...counts }));

      // --- By-agent breakdown ---
      const agentTaskMap = new Map<string, number>();
      const agentJobMap = new Map<string, number>();

      for (const row of taskRows) {
        if (row.assignedTo) {
          agentTaskMap.set(row.assignedTo as string, (agentTaskMap.get(row.assignedTo as string) ?? 0) + 1);
        }
      }
      for (const row of jobRows) {
        const agent = (row.createdByAgent as string) || "unknown";
        agentJobMap.set(agent, (agentJobMap.get(agent) ?? 0) + 1);
      }

      const allAgents = new Set([...agentTaskMap.keys(), ...agentJobMap.keys()]);
      const totalTasks = Math.max(taskRows.length, 1);
      const byAgent = Array.from(allAgents)
        .map((agent) => ({
          agent,
          tasks: agentTaskMap.get(agent) ?? 0,
          jobs: agentJobMap.get(agent) ?? 0,
          pct: Math.round(((agentTaskMap.get(agent) ?? 0) / totalTasks) * 1000) / 10,
        }))
        .toSorted((a, b) => b.tasks - a.tasks);

      // --- Totals ---
      const totals = {
        jobs: jobRows.length,
        tasks: taskRows.length,
        completedTasks: taskRows.filter((r) => r.status === "done").length,
        failedTasks: taskRows.filter((r) => r.status === "failed").length,
        activities: activityRows.length,
      };

      respond(true, { chartData, byAgent, totals });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to compute usage" });
    }
  });

  // Server-side resume cooldown gate. The orchestrator timer uses the
  // same window inside canSetNeedsResume; the RPC re-checks to avoid a
  // double-fire when the UI poll lands within ms of the timer tick.
  const RESUME_COOLDOWN_MS = 90_000;
  const MAX_RESUME_ATTEMPTS = 3;
  const canResumeNow = (job: any): boolean => {
    const o = job.orchestrator;
    if (!o) {
      return true;
    }
    // Honour the per-job cap (#29), including maxResumeAttempts=0. resumeJob
    // re-checks this authoritatively, but gating here avoids a pointless
    // dispatch + bail on the UI-poll path.
    if (resumeBudgetExhausted(job, MAX_RESUME_ATTEMPTS)) {
      return false;
    }
    if (!o.lastResumedAt) {
      return true;
    }
    return Date.now() - new Date(o.lastResumedAt).getTime() > RESUME_COOLDOWN_MS;
  };

  api.registerGatewayMethod("job.healthCheck", async ({ respond }: any) => {
    const healthLog = createTaggedLogger(api.logger, "health-check");
    const jobs = await listActiveJobs();
    // Sent after the loop, once every job's nudges are off its row: a send
    // awaited inside the loop would hold this snapshot open while a second
    // tab's poll reads the later jobs with their nudges still queued, and both
    // polls would then nudge those workers and save those rows.
    const nudgeSends: Array<() => Promise<void>> = [];

    for (const job of jobs) {
      // Task-level resume nudges: tell an existing worker session to continue
      // (preserves working context, avoids spawning a fresh worker). Drained
      // here and sent from here, as the runtime's own message. They used to be
      // handed to the browser, which sent each one as if a person had typed it
      // (orchestrator/task-resume-nudge.ts).
      const pendingNudges = (job.orchestrator?.taskResumeNudges ?? []).filter((n) => !n.deliveredAt);
      if (pendingNudges.length > 0) {
        job.orchestrator = {
          ...job.orchestrator,
          taskResumeNudges: (job.orchestrator?.taskResumeNudges ?? []).filter(
            (n) => !pendingNudges.some((p) => p.taskId === n.taskId && p.queuedAt === n.queuedAt),
          ),
        };
        job.updatedAt = new Date().toISOString();
        if ((await saveJob(job)) === false) {
          continue;
        }
        nudgeSends.push(() => sendTaskResumeNudges(job, pendingNudges, (p) => api.runtime.subagent.run(p), healthLog));
      }

      // Coordinator resume: now dispatched server-side. The orchestrator
      // timer (30s) already does this autonomously; firing here too means
      // the UI poll (15s) gives a snappier reaction when a user opens the
      // tab right after a stall is detected.
      // Resume when the cooldown allows, OR route a budget-exhausted job to
      // resumeJob so its guard parks it (alert + needsOperatorAt) rather than
      // resuming past the per-job cap (#29).
      if (
        job.status === "active" &&
        job.orchestrator?.needsResume &&
        (resumeBudgetExhausted(job, MAX_RESUME_ATTEMPTS) || canResumeNow(job))
      ) {
        await resumeJob(job, (p) => api.runtime.subagent.run(p), healthLog);
      }
    }

    for (const send of nudgeSends) {
      await send();
    }

    // `alerts` retained as empty for one release so older UI bundles that
    // still expect the field do not crash; remove once UI is past v?.?.?.
    // No `taskResumeAlerts`: the nudges are sent above, and a tab still on an
    // older bundle reads the missing field as none to send.
    respond(true, { alerts: [] });
  });
}
