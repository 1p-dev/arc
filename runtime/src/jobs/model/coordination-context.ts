/**
 * Helpers for the job-coordination pipeline: resolving workspaces, making
 * canonical coordinator/subagent session keys, and building the system-prompt
 * context strings that coordinator and worker agents see when they spawn.
 *
 * The plan and context files are read ONLY at the job's basePath. The main
 * workspace root is shared across every job, so a leftover plan.md from a
 * previous job leaks straight into unrelated prompts -- observed 2026-05-20,
 * when yesterday's haiku plan turned up in a Flowdown compile coordinator.
 *
 * `deriveRunStatus` used to be re-exported from here as well as from
 * `./safety.js`. One door now: both modules sit behind the same seam, so every
 * consumer reaches the one definition and nothing has two names for it.
 */

import { statSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { playerOneStatePath, isSamePath, resolvePlayerOneStateDir } from "../../canon/paths.js";
import { SessionStore } from "../../config/sessions.js";
import { truncateForModel } from "../../infra/truncate-for-model.js";
import { buildSandboxConstraints } from "../../orchestration/sandbox-constraints.js";
import type { Job, Run, Task, WorkspaceRef } from "../../orchestration/types.js";
import { getOrchestrationDb } from "../../player-one-db/orchestration-store.js";
import { initLocalWorkspace } from "../../workspaces/files.js";
import { COPY_SHARED_FILE, COPY_SPECIAL_FILE, CopyRefusedError } from "../../workspaces/pinned-copy.js";
import { workspaceFailureMessage } from "../../workspaces/tools/failure-message.js";
import { withJobLock } from "../orchestrator/job-mutex.js";
import { getJob, saveJob } from "../store/jobs.js";

export function workspaceErrorMessage(error: unknown): string {
  if (!(error instanceof Error)) {
    return "workspace_operation_failed";
  }
  switch (error.message) {
    case "invalid_workspace_path":
      return "Invalid workspace path.";
    case "workspace_path_not_directory":
      return "Requested path is not a directory.";
    case "workspace_path_not_file":
      return "Requested path is not a file.";
    case "workspace_file_too_large":
      return "File is too large to download via API.";
    case "workspace_upload_too_large":
      return "File is too large to upload via API.";
    case "workspace_file_exists":
      return "Target file already exists.";
    case COPY_SHARED_FILE:
      return `${refusedEntry(error)} is a hard link (another name on the disk shares its file), and a copy never reads through one. Delete it or replace it with an ordinary file, then try again.`;
    case COPY_SPECIAL_FILE:
      return `${refusedEntry(error)} is a socket, a pipe or a device, which a copy cannot carry.`;
    case "invalid_workspace_config":
      return "Workspace configuration is invalid for this job.";
    case "invalid_workspace_selector":
      return "Invalid workspace selector. Provide a valid workspaceIndex or workspaceLabel.";
    default:
      if (error.message.startsWith("unsupported_workspace_provider:")) {
        return `Unsupported workspace provider: ${error.message.split(":")[1] ?? "unknown"}`;
      }
      // Files created by a mis-configured cloud sync (rclone daemon running as
      // a different user, typically root) are unwritable for the runtime. Say
      // so instead of leaking a bare EACCES/EPERM.
      if (/\bE(ACCES|PERM)\b/.test(error.message)) {
        return "Permission denied — this file is owned by another system user. If it arrived via cloud sync, the rclone daemon is running as the wrong user (it must run as the gateway user).";
      }
      // A failed fs call carries the absolute host path in its message. The
      // caller addresses files by workspace-relative path, so an errno becomes
      // a sentence and any other absolute path is removed.
      return error.message ? workspaceFailureMessage(error) : "workspace_operation_failed";
  }
}

/** The entry a refused copy names, by its workspace path. */
function refusedEntry(error: Error): string {
  return error instanceof CopyRefusedError && error.entryPath ? `'${error.entryPath}'` : "A file in the copy";
}

export async function ensureJobWorkspace(job: Job): Promise<{ provider: string; uri: string; mountPath?: string }> {
  return ensureJobWorkspaceSelection(job).then((result) => result.workspace);
}

export function isActiveJob(job: Job): boolean {
  return job.status !== "completed" && job.status !== "archived";
}

export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function makeCoordinationSessionKey(coordinatorId: string, jobId: string, runId: string): string {
  return `agent:${coordinatorId}:subagent:job-${jobId}-${runId}`;
}

/**
 * Best-effort transcript path resolution for an arbitrary sessionKey.
 * Returns null when the agent/session metadata can't be located -- callers
 * treat that as "session unknown" rather than failing closed.
 *
 * Lives here (next to makeCoordinationSessionKey) so the orchestrator's
 * zombie-run watchdog and any other "is this session alive on disk"
 * check share the same path-resolution rules.
 */
export function resolveTranscriptPathForSession(sessionKey: string): string | null {
  const found = readSessionStoreEntry(sessionKey);
  if (!found) {
    return null;
  }
  const { agentId, entry } = found;
  const sessionFile =
    entry.sessionFile ??
    (entry.sessionId ? playerOneStatePath("agents", agentId, "sessions", `${entry.sessionId}.jsonl`) : undefined);
  if (!sessionFile) {
    return null;
  }
  return sessionFile.startsWith("/") ? sessionFile : path.join(resolvePlayerOneStateDir(), sessionFile);
}

type StoredSessionEntry = {
  sessionFile?: string;
  sessionId?: string;
  status?: string;
  endedAt?: number;
};

/** The session store row for a session key, with the agent it belongs to, or null when it cannot be read. */
function readSessionStoreEntry(sessionKey: string): { agentId: string; entry: StoredSessionEntry } | null {
  // sessionKey shape: "agent:<agentId>:..." or bare "<agentId>"
  const m = sessionKey.match(/^agent:([^:]+)/);
  const agentId = m ? m[1] : sessionKey.includes(":") ? null : sessionKey;
  if (!agentId) {
    return null;
  }
  const storePath = playerOneStatePath("agents", agentId, "sessions", "sessions.json");
  try {
    const entry = SessionStore.get(storePath, sessionKey) as StoredSessionEntry | undefined;
    return entry ? { agentId, entry } : null;
  } catch {
    return null;
  }
}

const ENDED_RUN_STATUSES = new Set(["done", "failed", "killed", "timeout"]);

/**
 * How the session's last run ended, as the gateway persisted it from the run's
 * lifecycle end (#577): its terminal status and when. Null while a run is
 * recorded as running, or when there is no such record.
 */
export function sessionRunEnd(sessionKey: string): { status: string; endedAt: number } | null {
  const entry = readSessionStoreEntry(sessionKey)?.entry;
  if (!entry?.status || !ENDED_RUN_STATUSES.has(entry.status)) {
    return null;
  }
  const endedAt = entry.endedAt;
  return typeof endedAt === "number" && Number.isFinite(endedAt) && endedAt > 0
    ? { status: entry.status, endedAt }
    : null;
}

/**
 * How long ago (ms) the session's transcript file was last written, or
 * null if the path can't be resolved / stat fails. The orchestrator uses
 * the freshness signal as worker liveness; the zombie-active-run reaper
 * uses the null / non-null discriminator to decide whether a recorded
 * coordinatorSessionKey points at a session that actually exists.
 * Returns null (not Infinity) when unknown so callers can distinguish
 * "definitely stale" from "can't tell" and fail safe.
 */
export function transcriptAgeMs(sessionKey: string): number | null {
  const transcriptPath = resolveTranscriptPathForSession(sessionKey);
  if (!transcriptPath) {
    return null;
  }
  try {
    const stats = statSync(transcriptPath);
    return Date.now() - stats.mtimeMs;
  } catch {
    return null;
  }
}

export function normaliseLocalPath(localPath: string): string {
  return path.resolve(localPath).replace(/[\\/]+$/, "");
}

export function resolveWorkspaceIdForLocalPathSync(localPath: string): string | null {
  const target = normaliseLocalPath(localPath);
  const db = getOrchestrationDb();
  const rows = db.prepare("SELECT id, localPath FROM workspaces").all() as Array<{
    id?: string;
    localPath?: string;
  }>;
  for (const row of rows) {
    if (!row.id || !row.localPath) {
      continue;
    }
    // Spelling-aware: `row.localPath` is PERSISTED and `localPath` is
    // routinely derived. Raw, a job could not find the Workspace it was
    // running in once the two sides spelled the config home differently.
    if (isSamePath(row.localPath, target)) {
      return row.id;
    }
  }
  return null;
}

export async function backfillRunSessionKeys(_job: Job, _runs: Run[]): Promise<void> {
  // Intentionally no-op. Persisting synthetic coordinator session keys makes
  // the UI point at sessions that were never actually created.
}

/** Extract the Status block and the active phase from a plan for worker context injection. */
function extractPlanContext(plan: string | undefined, taskTitle: string): string {
  if (!plan?.trim()) {
    return "";
  }

  const lines = plan.split("\n");
  const parts: string[] = [];

  // Extract Status block (## Status until next ##)
  let inStatus = false;
  for (const line of lines) {
    if (/^## Status\b/i.test(line)) {
      inStatus = true;
      parts.push(line);
      continue;
    }
    if (inStatus && line.startsWith("## ")) {
      inStatus = false;
      break;
    }
    if (inStatus) {
      parts.push(line);
    }
  }

  // Find the phase containing this task (match by task title substring)
  const normTitle = taskTitle.toLowerCase().trim();
  let phaseStart = -1;
  let phaseEnd = lines.length;
  for (let i = 0; i < lines.length; i++) {
    if (/^### Phase \d/i.test(lines[i])) {
      if (phaseStart >= 0 && phaseEnd === lines.length) {
        phaseEnd = i;
      }
      // Check if this phase contains our task
      for (let j = i + 1; j < lines.length && !/^### Phase \d/i.test(lines[j]); j++) {
        if (lines[j].toLowerCase().includes(normTitle)) {
          phaseStart = i;
          phaseEnd = lines.length;
          break;
        }
      }
    }
  }
  // Find end of matched phase
  if (phaseStart >= 0) {
    for (let i = phaseStart + 1; i < lines.length; i++) {
      if (/^### Phase \d/i.test(lines[i]) || lines[i].startsWith("## ")) {
        phaseEnd = i;
        break;
      }
    }
    parts.push("", ...lines.slice(phaseStart, phaseEnd));
  }

  if (parts.length === 0) {
    return "";
  }
  const excerpt = parts.join("\n").trim();
  // Cap at 800 chars to keep worker context lean -- and say so. A bare ellipsis
  // reads as the end of a short plan, so a worker that believes it has the whole
  // plan will not go and read the file.
  const capped = truncateForModel(excerpt, 800, {
    what: "excerpt",
    howToGetTheRest: "`workspace_read_file` on `plan.md` in the workspace returns the whole plan.",
  });
  return `\n\n## Plan Context\n\n${capped}`;
}

/**
 * Read the job's plan.md, scoped to the job's basePath inside the workspace.
 *
 * Never reads from the workspace root. The main workspace root is shared
 * across every job; a leftover plan.md from a previous job (observed:
 * yesterday's haiku plan injected into a Flowdown compile coordinator,
 * 2026-05-20) leaks straight into unrelated prompts.
 *
 * Returns null when:
 *   - `workspace.path` is missing -- workspace is not job-scoped, refuse
 *     to read anything (the alternative is reading whatever stale file
 *     happens to be at the root).
 *   - plan.md doesn't exist at the scoped location.
 */
export async function readPlanFile(workspace: WorkspaceRef): Promise<string | null> {
  if (!workspace.path) {
    return null;
  }
  try {
    return await fs.readFile(path.join(workspace.uri, workspace.path, "plan.md"), "utf-8");
  } catch {
    return null;
  }
}

/** Same scoping rule as readPlanFile: refuse to read workspace-root context.md. */
async function readContextFile(workspace: WorkspaceRef): Promise<string | null> {
  if (!workspace.path) {
    return null;
  }
  try {
    return await fs.readFile(path.join(workspace.uri, workspace.path, "context.md"), "utf-8");
  } catch {
    return null;
  }
}

export async function buildTaskWorkerContext(job: Job, task: Task, workspaceRefs: WorkspaceRef[]): Promise<string> {
  const indexes = task.workspaceIndexes?.length ? task.workspaceIndexes : [0];
  const workspaceLines = indexes
    .map((index) => workspaceRefs[index])
    .filter((workspace): workspace is WorkspaceRef => Boolean(workspace))
    .map((workspace, idx) => {
      const realIndex = indexes[idx] ?? 0;
      const label = workspace.label?.trim() ? ` (${workspace.label.trim()})` : "";
      return `- [${realIndex}] ${workspace.provider}:${workspace.uri}${label}${workspace.mountPath ? ` [mount: ${workspace.mountPath}]` : ""}`;
    });

  const sandboxBlock = job.team.config.sandbox?.enabled
    ? buildSandboxConstraints(job.team.config.sandbox, workspaceRefs)
    : "";

  const primary = workspaceRefs[0];
  const [planText, contextText] = await Promise.all([
    primary ? readPlanFile(primary) : null,
    primary ? readContextFile(primary) : null,
  ]);
  const planContext = extractPlanContext(planText ?? undefined, task.title);
  const isFlowdownCompile = job.team.config.workflow?.kind === "flowdown-compile";
  const isFlowdownRevision = isFlowdownCompile && job.team.config.workflow?.operation === "revise";
  const completionResultInstruction = isFlowdownCompile
    ? "FLOWDOWN COMPLETION RESULT: Return only the compact typed evidence required by `flowdown-compiler-node`. Do not repeat the plan, individual acceptance-case prose, coverage rows, revision history or diagnostic narrative; those remain in their canonical files and typed build result."
    : "COMPLETION RESULT SHAPE: The `result` string in `task_complete` MUST enumerate every output file with BOTH (a) the full workspace location -- workspace name + relative path, e.g. `main / haikus.md` -- and (b) the `workspace://workspaceId/path` link from `workspace_write_file.workspaceLink`. The coordinator relays this verbatim to the operator; if you omit the location or the link the operator cannot find the file. If you deliberately deleted one of the files you name -- a cleanup step -- pass its path in `deletedOutputs` so the completion check reads the absence as intended.";
  const planInstruction = isFlowdownRevision
    ? "FLOWDOWN REVISION BOUNDARY: This is a focused correction to the latest accepted build. Do not create, copy, read or update plan.md. Load flowdown-revise, change only the sealed amendment, test it and re-accept with flow_build."
    : isFlowdownCompile
      ? "FLOWDOWN PLAN BOUNDARY: `plan.md` is compile context, not a living progress log. A complex-flow coordinator may amend it before compiler dispatch; a simple-flow worker may amend it before the first valid `flow_build` call. Once bound, leave it unchanged. Do not append completion, test, acceptance, coverage or revision results; return those through typed task evidence."
      : "PLAN UPDATE OBLIGATION: After completing or failing, update the living plan. Read the `plan-update` skill, then use `workspace_read_file` and `workspace_write_file` to update `plan.md` in the job workspace.";

  return [
    "## Task Assignment",
    "",
    `Job: ${job.title} (${job.id})`,
    `Task: ${task.title} (${task.id})`,
    `Run: ${task.runId}`,
    "",
    task.description ? `Task details: ${task.description}` : "Task details: (none provided)",
    "",
    "Task workspaces:",
    ...(workspaceLines.length > 0 ? workspaceLines : ["- [0] primary workspace"]),
    "",
    ...(sandboxBlock ? [sandboxBlock, ""] : []),
    ...(contextText ? ["## Memory Context", "", contextText.trim(), ""] : []),
    "WORKSPACE OBLIGATION: Save ALL output files, deliverables, and artifacts to the job workspace listed above. Use `workspace_write_file` with the workspace ID, or write directly to the filesystem path shown. Do NOT save outputs to your own agent workspace or any other location. The operator and other agents can only see files in the job workspace. For scratch/temporary files, use `workspace_write_file` with `temp: true` to write to the tmp/ folder of the current project's workspace.",
    "FILE LINK OBLIGATION: workspace:// links MUST use a workspace ID returned by a tool (`workspace_write_file`, `workspace_list`, `workspace_get`) -- it is ALWAYS a UUID. NEVER substitute a workspace name, slug, agent ID, or path segment. The string `main` is the default agent's name, NOT a workspace ID; a link like `workspace://main/...` is broken and shows the operator a \"Workspace main not found\" page. If you delegated work and did not write the file yourself, the only valid link is the `workspaceLink` the worker or coordinator reported back. If you don't have one, describe where the file is in words -- do not invent a link.",
    "TASK COMPLETION OBLIGATION: You MUST call `task_complete(taskId, jobId, result)` when finished, or `task_fail(taskId, jobId, reason)` if you attempted the work and could not complete it. If a task is no longer needed (plan changed, superseded, triviality gate fired), use `task_drop(taskId, jobId, reason)` instead -- `task_fail` is for genuine failures and triggers operator alerts.",
    completionResultInstruction,
    planInstruction,
    ...(!isFlowdownRevision && planContext ? [planContext] : []),
  ].join("\n");
}

export function buildCoordinatorContext(job: Job, tasks: Task[], agentId: string): string {
  const myTasks = tasks.filter((task) => task.assignedTo === agentId);
  const pendingCount = tasks.filter((task) => task.status === "pending").length;
  const inProgressCount = tasks.filter((task) => ["planning", "approved", "claimed"].includes(task.status)).length;
  const doneCount = tasks.filter((task) => task.status === "done").length;
  const role = job.team.members.find((member) => member.agentId === agentId)?.role ?? "member";

  const lines: string[] = [
    "## Job System",
    "",
    "You are in a job coordination session. Use the delegation workflow and keep work moving until completion.",
    "",
    `### Job: ${job.title} (ID: ${job.id})`,
    `Role: coordinator (${job.team.coordinator.role || role})`,
    `Tasks: ${pendingCount} pending, ${inProgressCount} in progress, ${doneCount} done`,
    "",
    "As coordinator, dispatch every persisted task with task_spawn_worker. It atomically claims the task and starts its worker session. Include a self-contained brief with jobId, runId, task_complete/task_fail instructions, and the required taskType. After each lifecycle event, call job_status and proceed to the next task. Do NOT stop until all tasks are done. Use task_retry to re-queue failed tasks. When a task is no longer needed (plan changed, superseded, triviality gate), use task_drop -- NOT task_fail -- to close it cleanly without raising an operator alert.",
    "PROJECT SCOPE OBLIGATION: This coordination session is pinned to the job's Project. Never switch Projects to chase a Workspace or other resource. Repair access within the job's Project or report the access blocker to the calling session.",
    "NEVER do task work yourself. You coordinate and delegate only. Dispatch specialist agents (coder, researcher, designer, general) to do the work.",
    "Always call task_spawn_worker for task work. Do NOT split task creation, claiming, and worker start across separate calls.",
    "When creating dependent tasks, never write placeholder dependsOn IDs. Create the prerequisite task first, capture its real task ID, then use that exact ID in downstream dependsOn lists.",
    "If task_spawn_worker returns an error or forbidden status, call task_fail, then use operator_ask if you need a reply to proceed or operator_notify if this is a one-way alert.",
  ];

  if (myTasks.length > 0) {
    lines.push("");
    lines.push("Current assigned tasks:");
    for (const task of myTasks) {
      lines.push(`- [${task.status}] ${task.title} (ID: ${task.id}, Run: ${task.runId})`);
    }
  }

  if (job.team.config.workflow?.kind === "flowdown-compile") {
    lines.push("");
    if (job.team.config.workflow.operation === "revise") {
      lines.push(
        "FLOWDOWN REVISION: Resume this run with one new coding correction task for flowdown-compiler. Do not create a planner, a new run or a new plan.md, and do not repeat the structural compile. The worker loads flowdown-revise, applies the sealed amendment, tests and calls flow_build.",
      );
    } else {
      lines.push(
        "FLOWDOWN PLAN BOUNDARY: You may correct the canonical compile plan while preparing it. For a complex flow it becomes immutable when the compiler is dispatched; for a simple flow it becomes immutable on the first valid flow_build call. After binding, record outcomes in typed task and build evidence. A decision change requires a fresh compile stage.",
      );
    }
  }

  lines.push("");
  lines.push(
    "Available job tools: job_create, job_list, job_status, job_run, run_create, run_start, run_complete, task_add, task_spawn_worker, task_complete, task_fail, task_drop, task_retry, task_log, task_attach, task_link_session, operator_ask, operator_notify, teammate, teammate_inbox, task_submit_plan, task_approve_plan, task_reject_plan",
  );

  return lines.join("\n");
}

function needsWorkspaceBackfill(workspaces: WorkspaceRef[] | undefined): boolean {
  if (!Array.isArray(workspaces) || workspaces.length === 0) {
    return true;
  }
  return workspaces.some(
    (workspace) =>
      workspace?.provider === "local" && (typeof workspace.uri !== "string" || workspace.uri.trim().length === 0),
  );
}

export async function ensureJobWorkspaceSelection(
  job: Job,
  selector?: { workspaceIndex?: number; workspaceLabel?: string },
): Promise<{ workspace: WorkspaceRef; workspaceIndex: number; workspaces: WorkspaceRef[] }> {
  let workspaces = Array.isArray(job.workspaces) ? [...job.workspaces] : [];
  let changed = false;

  if (workspaces.length === 0) {
    workspaces = [await initLocalWorkspace(job.id)];
    changed = true;
  }

  const ensured: WorkspaceRef[] = [];
  const primaryLocal = workspaces.find(
    (workspace) => workspace.provider === "local" && workspace.uri.trim().length > 0,
  );

  for (let index = 0; index < workspaces.length; index += 1) {
    const workspace = workspaces[index];
    if (!workspace || typeof workspace.provider !== "string" || typeof workspace.uri !== "string") {
      throw new Error("invalid_workspace_config");
    }

    if (workspace.provider === "local") {
      const hasUri = workspace.uri.trim().length > 0;
      const defaultUri = primaryLocal?.uri ? path.join(primaryLocal.uri, `workspace-${index + 1}`) : undefined;
      const localWorkspace = await initLocalWorkspace(
        hasUri ? job.id : `${job.id}-${index + 1}`,
        hasUri ? workspace.uri : index === 0 ? undefined : defaultUri,
      );
      ensured.push({ ...localWorkspace, mountPath: workspace.mountPath, label: workspace.label });
      ensured[ensured.length - 1].workspaceId = workspace.workspaceId;
      if (!hasUri) {
        changed = true;
      }
    } else {
      if (workspace.uri.trim().length === 0) {
        throw new Error("invalid_workspace_config");
      }
      ensured.push(workspace);
    }
  }

  let resolvedIndex = typeof selector?.workspaceIndex === "number" ? selector.workspaceIndex : 0;
  if (selector?.workspaceLabel) {
    const byLabel = ensured.findIndex(
      (workspace) => workspace.label?.toLowerCase() === selector.workspaceLabel?.toLowerCase(),
    );
    if (byLabel < 0) {
      throw new Error("invalid_workspace_selector");
    }
    resolvedIndex = byLabel;
  }

  if (!Number.isInteger(resolvedIndex) || resolvedIndex < 0 || resolvedIndex >= ensured.length) {
    throw new Error("invalid_workspace_selector");
  }

  if (changed) {
    // Re-read and merge under the job lock instead of writing back this
    // caller's snapshot. `initLocalWorkspace` awaits filesystem I/O, so a
    // slow pass racing `resumeJob` (or any other locked job writer) used to
    // overwrite the entire row -- resetting `orchestrator.resumeAttempts`
    // and letting a second resume pass claim the last attempt again.
    await withJobLock(job.id, async () => {
      const latest = await getJob(job.id);
      if (!latest) {
        job.workspaces = ensured;
        return;
      }
      if (needsWorkspaceBackfill(latest.workspaces)) {
        latest.workspaces = ensured;
        latest.updatedAt = new Date().toISOString();
        await saveJob(latest);
        job.updatedAt = latest.updatedAt;
      }
      job.workspaces = latest.workspaces;
    });
  }

  return { workspace: ensured[resolvedIndex], workspaceIndex: resolvedIndex, workspaces: ensured };
}
