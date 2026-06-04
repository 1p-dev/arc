/**
 * Helpers for the job-coordination pipeline: deriving run status,
 * resolving workspaces, making canonical coordinator/subagent session
 * keys, and building the system-prompt context strings that coordinator
 * and worker agents see when they spawn.
 */

import * as fs from "fs/promises";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import * as path from "path";
import { buildSandboxConstraints } from "./sandbox.js";
import { getDb } from "./db.js";
import { saveJob } from "./registry.js";
import { initLocalWorkspace } from "./workspace.js";
import type { Job, Run, Task, WorkspaceRef } from "./types.js";

export function deriveRunStatus(run: Run, tasks: Task[]): Run["status"] {
  if (run.status === "planned") return "planned";

  const runTasks = tasks.filter((task) => task.runId === run.id);
  if (runTasks.length === 0) {
    if (run.status === "active") return "active";
    if (run.status === "done") return "done";
    if (run.status === "failed") return "failed";
    return "pending";
  }
  if (runTasks.every((task) => task.status === "done")) return "done";
  if (runTasks.some((task) => ["planning", "approved", "claimed"].includes(task.status))) return "active";
  if (runTasks.some((task) => task.status === "failed")) return "failed";
  return "pending";
}

export function workspaceErrorMessage(error: unknown): string {
  if (!(error instanceof Error)) return "workspace_operation_failed";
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
    case "invalid_workspace_config":
      return "Workspace configuration is invalid for this job.";
    case "invalid_workspace_selector":
      return "Invalid workspace selector. Provide a valid workspaceIndex or workspaceLabel.";
    default:
      if (error.message.startsWith("unsupported_workspace_provider:")) {
        return `Unsupported workspace provider: ${error.message.split(":")[1] ?? "unknown"}`;
      }
      return error.message || "workspace_operation_failed";
  }
}

export async function ensureJobWorkspace(job: any): Promise<{ provider: string; uri: string; mountPath?: string }> {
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
 * zombie-run watchdog AND run_start's "reuse existing coord session"
 * check share the same path-resolution rules.
 */
export function resolveTranscriptPathForSession(sessionKey: string): string | null {
  // sessionKey shape: "agent:<agentId>:..." or bare "<agentId>"
  const m = sessionKey.match(/^agent:([^:]+)/);
  const agentId = m ? m[1] : (sessionKey.includes(":") ? null : sessionKey);
  if (!agentId) return null;
  const storePath = path.join(homedir(), ".openclaw", "agents", agentId, "sessions", "sessions.json");
  try {
    const raw = readFileSync(storePath, "utf-8");
    const store: Record<string, { sessionFile?: string; sessionId?: string }> = JSON.parse(raw);
    const entry = store[sessionKey];
    if (!entry) return null;
    const sessionFile = entry.sessionFile
      ?? (entry.sessionId ? path.join(homedir(), ".openclaw", "agents", agentId, "sessions", `${entry.sessionId}.jsonl`) : undefined);
    if (!sessionFile) return null;
    return sessionFile.startsWith("/") ? sessionFile : path.join(homedir(), ".openclaw", sessionFile);
  } catch {
    return null;
  }
}

/**
 * How long ago (ms) the session's transcript file was last written, or
 * null if the path can't be resolved / stat fails. The orchestrator uses
 * the freshness signal as worker liveness; run_start uses the null /
 * non-null discriminator to decide whether to reuse an existing
 * coordinator session vs mint a fresh key. Returns null (not Infinity)
 * when unknown so callers can distinguish "definitely stale" from
 * "can't tell" and fail safe.
 */
export function transcriptAgeMs(sessionKey: string): number | null {
  const transcriptPath = resolveTranscriptPathForSession(sessionKey);
  if (!transcriptPath) return null;
  try {
    const stats = statSync(transcriptPath);
    return Date.now() - stats.mtimeMs;
  } catch {
    return null;
  }
}

/**
 * Pick the coordinator session key for a run that's about to be started.
 * One coordinator session per job: if a sibling run on this job already
 * has a coordinatorSessionKey AND that session's file exists on disk,
 * reuse it. Otherwise mint a fresh canonical key for this run.
 *
 * Both run_start (tool) and the job.runStart RPC call this so the
 * one-coordinator-per-job invariant is enforced regardless of who
 * starts the run (LLM coordinator vs UI button). Duplicating the mint
 * logic across the two call sites is what produced the parallel-
 * coordinator pattern observed on job c2a0c2e6.
 *
 * Returns the resolved sessionKey and a `reused` flag so callers can
 * tell the LLM "you ARE the existing coordinator" vs "you're a fresh
 * one" in their suggestedTask wording.
 */
export function assignCoordinatorSessionKey(
  coordinatorId: string,
  jobId: string,
  currentRunId: string,
  runs: Run[],
): { sessionKey: string; reused: boolean } {
  const candidates = runs
    .filter((r) => r.id !== currentRunId && r.coordinatorSessionKey)
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  for (const candidate of candidates) {
    const key = candidate.coordinatorSessionKey!;
    if (transcriptAgeMs(key) !== null) {
      return { sessionKey: key, reused: true };
    }
  }
  return { sessionKey: makeCoordinationSessionKey(coordinatorId, jobId, currentRunId), reused: false };
}

export function normaliseLocalPath(localPath: string): string {
  return path.resolve(localPath).replace(/[\\/]+$/, "");
}

export function resolveWorkspaceIdForLocalPathSync(localPath: string): string | null {
  const target = normaliseLocalPath(localPath);
  const db = getDb();
  const rows = db.prepare("SELECT id, localPath FROM workspaces").all() as Array<{
    id?: string;
    localPath?: string;
  }>;
  for (const row of rows) {
    if (!row.id || !row.localPath) continue;
    if (normaliseLocalPath(row.localPath) === target) {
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
  if (!plan?.trim()) return "";

  const lines = plan.split("\n");
  const parts: string[] = [];

  // Extract Status block (## Status until next ##)
  let inStatus = false;
  for (const line of lines) {
    if (/^## Status\b/i.test(line)) { inStatus = true; parts.push(line); continue; }
    if (inStatus && /^## /.test(line)) { inStatus = false; break; }
    if (inStatus) parts.push(line);
  }

  // Find the phase containing this task (match by task title substring)
  const normTitle = taskTitle.toLowerCase().trim();
  let phaseStart = -1;
  let phaseEnd = lines.length;
  for (let i = 0; i < lines.length; i++) {
    if (/^### Phase \d/i.test(lines[i])) {
      if (phaseStart >= 0 && phaseEnd === lines.length) phaseEnd = i;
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
      if (/^### Phase \d/i.test(lines[i]) || /^## /.test(lines[i])) { phaseEnd = i; break; }
    }
    parts.push("", ...lines.slice(phaseStart, phaseEnd));
  }

  if (parts.length === 0) return "";
  const excerpt = parts.join("\n").trim();
  // Cap at 800 chars to keep worker context lean
  const capped = excerpt.length > 800 ? excerpt.slice(0, 800) + "\n..." : excerpt;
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
  if (!workspace.path) return null;
  try {
    return await fs.readFile(path.join(workspace.uri, workspace.path, "plan.md"), "utf-8");
  } catch {
    return null;
  }
}

/** Same scoping rule as readPlanFile: refuse to read workspace-root context.md. */
async function readContextFile(workspace: WorkspaceRef): Promise<string | null> {
  if (!workspace.path) return null;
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
    "WORKSPACE OBLIGATION: Save ALL output files, deliverables, and artifacts to the job workspace listed above. Use `workspace_write_file` with the workspace ID, or write directly to the filesystem path shown. Do NOT save outputs to your own agent workspace or any other location. The operator and other agents can only see files in the job workspace. For scratch/temporary files, use `workspace_write_file` with `temp: true` to write to the default workspace's tmp/ folder.",
    "FILE LINK OBLIGATION: workspace:// links MUST use a workspace ID returned by a tool (`workspace_write_file`, `workspace_list`, `workspace_get`) -- it is ALWAYS a UUID. NEVER substitute a workspace name, slug, agent ID, or path segment. The string `main` is the default agent's name, NOT a workspace ID; a link like `workspace://main/...` is broken and shows the operator a \"Workspace main not found\" page. If you delegated work and did not write the file yourself, the only valid link is the `workspaceLink` the worker or coordinator reported back. If you don't have one, describe where the file is in words -- do not invent a link.",
    "TASK COMPLETION OBLIGATION: You MUST call `task_complete(taskId, jobId, result)` when finished, or `task_fail(taskId, jobId, reason)` if you attempted the work and could not complete it. If a task is no longer needed (plan changed, superseded, triviality gate fired), use `task_drop(taskId, jobId, reason)` instead -- `task_fail` is for genuine failures and triggers operator alerts.",
    "COMPLETION RESULT SHAPE: The `result` string in `task_complete` MUST enumerate every output file with BOTH (a) the full workspace location -- workspace name + relative path, e.g. `main / haikus.md` -- and (b) the `workspace://workspaceId/path` link from `workspace_write_file.workspaceLink`. The coordinator relays this verbatim to the operator; if you omit the location or the link the operator cannot find the file.",
    "PLAN UPDATE OBLIGATION: After completing or failing, update the living plan. Read the `plan-update` skill, then use `workspace_read_file` and `workspace_write_file` to update `plan.md` in the job workspace.",
    ...(planContext ? [planContext] : []),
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
    "As coordinator, use the delegation workflow: task_claim -> sessions_spawn (include taskId+jobId+runId and task_complete/task_fail instruction) -> task_link_session. After each announcement, call job_status and proceed to the next task. Do NOT stop until all tasks are done. Use task_retry to re-queue failed tasks. When a task is no longer needed (plan changed, superseded, triviality gate), use task_drop -- NOT task_fail -- to close it cleanly without raising an operator alert.",
    "NEVER do task work yourself. You coordinate and delegate only. Spawn specialist agents (coder, researcher, designer, general) to do the work.",
    "Always call sessions_spawn -- the gateway is correctly configured for agent spawning. Do NOT assume spawn will fail.",
    "When calling sessions_spawn for task workers, pass only task + agentId + label + thinking. Do NOT set mode or thread -- those are for chat-thread binding (e.g. Discord) and fail on other channels. Default mode=run is correct for every task delegation.",
    "When creating dependent tasks, never write placeholder dependsOn IDs. Create the prerequisite task first, capture its real task ID, then use that exact ID in downstream dependsOn lists.",
    "If sessions_spawn returns status: \"error\" or \"forbidden\": call task_fail, then use operator_ask if you need a reply to proceed or operator_notify if this is a one-way alert.",
  ];

  if (myTasks.length > 0) {
    lines.push("");
    lines.push("Current assigned tasks:");
    for (const task of myTasks) {
      lines.push(`- [${task.status}] ${task.title} (ID: ${task.id}, Run: ${task.runId})`);
    }
  }

  lines.push("");
  lines.push("Available job tools: job_create, job_list, job_status, job_run, run_create, run_start, run_complete, task_add, task_claim, task_complete, task_fail, task_drop, task_retry, task_log, task_attach, task_link_session, operator_ask, operator_notify, teammate_message, teammate_broadcast, teammate_inbox, task_submit_plan, task_approve_plan, task_reject_plan");

  return lines.join("\n");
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
  const primaryLocal = workspaces.find((workspace) => workspace.provider === "local" && workspace.uri.trim().length > 0);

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
      if (!hasUri) changed = true;
    } else {
      if (workspace.uri.trim().length === 0) throw new Error("invalid_workspace_config");
      ensured.push(workspace);
    }
  }

  let resolvedIndex = typeof selector?.workspaceIndex === "number" ? selector.workspaceIndex : 0;
  if (selector?.workspaceLabel) {
    const byLabel = ensured.findIndex(
      (workspace) => workspace.label?.toLowerCase() === selector.workspaceLabel?.toLowerCase(),
    );
    if (byLabel < 0) throw new Error("invalid_workspace_selector");
    resolvedIndex = byLabel;
  }

  if (!Number.isInteger(resolvedIndex) || resolvedIndex < 0 || resolvedIndex >= ensured.length) {
    throw new Error("invalid_workspace_selector");
  }

  if (changed) {
    job.workspaces = ensured;
    job.updatedAt = new Date().toISOString();
    await saveJob(job);
  }

  return { workspace: ensured[resolvedIndex], workspaceIndex: resolvedIndex, workspaces: ensured };
}
