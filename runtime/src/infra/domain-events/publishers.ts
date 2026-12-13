import { isOperatorPassthroughSessionKey, PASSTHROUGH_AGENT_ID } from "../../agents/policy/system-agents.js";
import { publishDomainEvent } from "./bus.js";
import type { DomainEvent } from "./types.js";

/**
 * Sessions owned by the internal passthrough agent. Fold's file summaries run
 * through the runtime's /v1/chat/completions as passthrough, and one reindex
 * burst produced ~70 of them in seven minutes. They are infrastructure rather
 * than a teammate: the sidebar hides them from every list, so nothing a user can
 * see changes when they mutate.
 *
 * The exception is the `aa` scope -- a chat the operator started from the chat
 * UI in passthrough mode. That one IS listed and IS opened, so it drives these
 * consumers like any other chat.
 */
const PASSTHROUGH_SESSION_PREFIX = `agent:${PASSTHROUGH_AGENT_ID}:`;

function isInternalPassthroughSessionKey(sessionKey: string): boolean {
  return sessionKey.startsWith(PASSTHROUGH_SESSION_PREFIX) && !isOperatorPassthroughSessionKey(sessionKey);
}

function now(): string {
  return new Date().toISOString();
}

function dispatch(event: Omit<DomainEvent, "createdAt">): void {
  void publishDomainEvent({
    ...event,
    createdAt: now(),
  });
}

export function emitJobUpdated(jobId: string, payload?: Record<string, unknown>): void {
  dispatch({
    type: "job.updated",
    scopeKey: `job:${jobId}`,
    entityType: "job",
    entityId: jobId,
    jobId,
    payload,
  });
}

export function emitJobDeleted(jobId: string, payload?: Record<string, unknown>): void {
  dispatch({
    type: "job.deleted",
    scopeKey: `job:${jobId}`,
    entityType: "job",
    entityId: jobId,
    jobId,
    payload,
  });
}

export function emitTasksUpdated(jobId: string, payload?: Record<string, unknown>): void {
  dispatch({
    type: "tasks.updated",
    scopeKey: `job_tasks:${jobId}`,
    entityType: "taskset",
    entityId: jobId,
    jobId,
    payload,
  });
}

export function emitRunsUpdated(jobId: string, payload?: Record<string, unknown>): void {
  dispatch({
    type: "runs.updated",
    scopeKey: `job_runs:${jobId}`,
    entityType: "runset",
    entityId: jobId,
    jobId,
    payload,
  });
}

export function emitMailboxUpdated(jobId: string, payload?: Record<string, unknown>): void {
  dispatch({
    type: "mailbox.updated",
    scopeKey: `job_mailbox:${jobId}`,
    entityType: "mailbox",
    entityId: jobId,
    jobId,
    payload,
  });
}

export function emitActivityUpdated(jobId: string, taskId?: string, payload?: Record<string, unknown>): void {
  dispatch({
    type: "activity.updated",
    scopeKey: `job_activity:${jobId}`,
    entityType: "activity",
    entityId: jobId,
    jobId,
    taskId,
    payload,
  });
}

export function emitWorkspaceUpdated(workspaceId: string, payload?: Record<string, unknown>): void {
  dispatch({
    type: "workspace.updated",
    scopeKey: `workspace:${workspaceId}`,
    entityType: "workspace",
    entityId: workspaceId,
    workspaceId,
    payload,
  });
}

export function emitWorkspaceDeleted(workspaceId: string, payload?: Record<string, unknown>): void {
  dispatch({
    type: "workspace.deleted",
    scopeKey: `workspace:${workspaceId}`,
    entityType: "workspace",
    entityId: workspaceId,
    workspaceId,
    payload,
  });
}

export function emitWorkspaceFilesUpdated(workspaceId: string, payload?: Record<string, unknown>): void {
  dispatch({
    type: "workspace.files.updated",
    scopeKey: `workspace_files:${workspaceId}`,
    entityType: "workspace_files",
    entityId: workspaceId,
    workspaceId,
    payload,
  });
}

export function emitSessionIndexUpdated(sessionKey: string, payload?: Record<string, unknown>): void {
  // Every consumer of this event reacts to a session a user can see: the
  // sidebar refetches its whole list, and the search indexer reingests the
  // transcript. An INTERNAL passthrough run drives both for a session that is
  // never listed and never opened, so the work is pure waste and, in bulk,
  // floods every connected client. The operator's own passthrough chat is
  // listed and opened, so it publishes. The bulk repair key "*" is not a
  // session key and is deliberately unaffected.
  if (isInternalPassthroughSessionKey(sessionKey)) {
    return;
  }
  dispatch({
    type: "session_index.updated",
    scopeKey: "session_index",
    entityType: "session_index",
    entityId: sessionKey,
    payload,
  });
}

/** Lightweight UI-only read-state signal. Kept separate from
 * session_index.updated so chat history, search indexing and unrelated session
 * metadata consumers do not refetch when a thread is merely opened. */
export function emitSessionIndexRead(sessionKey: string): void {
  dispatch({
    type: "session_index.read",
    scopeKey: "session_index",
    entityType: "session_index",
    entityId: sessionKey,
    payload: { unread: false, unreadAgentCount: 0 },
  });
}

/** Bulk twin of `emitSessionIndexRead`, for clearing a whole scope at once. One
 * signal rather than one per chat: list surfaces refetch once instead of once
 * per row, and a consumer watching a single chat correctly ignores it, because
 * the chat it is watching is open and therefore already read.
 *
 * Carries its own event type and an id naming the scope it cleared. Neither
 * field ever stands in for a chat: an id that means "a chat" in one event and
 * "everything" in another is the kind of doubled meaning that reads correctly
 * until the next consumer arrives. */
export function emitSessionIndexReadScope(scope: {
  projectId?: string;
  agentId?: string;
  /** The chat kinds the scope was narrowed to; absent means every kind. */
  kinds?: string[];
  /** True when the scope was narrowed to chats the operator participated in. */
  participated?: boolean;
  count: number;
}): void {
  dispatch({
    type: "session_index.read_scope",
    scopeKey: "session_index",
    entityType: "session_index",
    entityId: sessionIndexReadScopeId(scope),
    payload: { unread: false, unreadAgentCount: 0, scope },
  });
}

/** The id of a `session_index.read_scope` event: `<project>|<agent>`, where an
 * omitted half reads `all-projects` or `all-agents`. Small as it is, it is a
 * grammar, so it gets one owner -- build it here rather than assembling the
 * string at a call site, and mirror this definition if a consumer ever needs to
 * read it back apart. Nothing parses it today, so no parser is written yet. */
export function sessionIndexReadScopeId(scope: { projectId?: string; agentId?: string }): string {
  return [
    scope.projectId ? `project:${scope.projectId}` : "all-projects",
    scope.agentId ? `agent:${scope.agentId}` : "all-agents",
  ].join("|");
}

/**
 * Broadcast once when a compaction episode of a session opens, whoever started
 * it, so clients show it and reconcile the durable typed status rows promptly.
 * The one caller is agents/compaction-activity.ts, whose
 * `ChatCompactionStartPayload` is the payload.
 */
export function emitChatCompactionStart(sessionKey: string, payload?: Record<string, unknown>): void {
  dispatch({
    type: "chat.compaction.start",
    scopeKey: `chat_compaction:${sessionKey}`,
    entityType: "chat_compaction",
    entityId: sessionKey,
    payload,
  });
}

/**
 * Pair to {@link emitChatCompactionStart}: once per episode, when it ends in
 * any way, with `ChatCompactionEndPayload` (agents/compaction-activity.ts).
 */
export function emitChatCompactionEnd(sessionKey: string, payload?: Record<string, unknown>): void {
  dispatch({
    type: "chat.compaction.end",
    scopeKey: `chat_compaction:${sessionKey}`,
    entityType: "chat_compaction",
    entityId: sessionKey,
    payload,
  });
}

/**
 * A turn in this chat has made no progress for the stuck threshold (#778).
 * Written once per stall by the diagnostic heartbeat (`logging/diagnostic.ts`),
 * which never stops the turn. The row in the outbox is what survives a restart;
 * the chat reads the notice itself from `chat.activity`.
 */
export function emitChatReplyStuck(sessionKey: string, payload?: Record<string, unknown>): void {
  dispatch({
    type: "chat.reply.stuck",
    scopeKey: `chat_reply:${sessionKey}`,
    entityType: "chat_reply",
    entityId: sessionKey,
    payload,
  });
}

/** Pair to {@link emitChatReplyStuck}: the turn moved again, or the run ended. */
export function emitChatReplyStuckCleared(sessionKey: string, payload?: Record<string, unknown>): void {
  dispatch({
    type: "chat.reply.stuck.cleared",
    scopeKey: `chat_reply:${sessionKey}`,
    entityType: "chat_reply",
    entityId: sessionKey,
    payload,
  });
}

export function emitMemorySystemsUpdated(slug: string, payload?: Record<string, unknown>): void {
  dispatch({
    type: "memory_systems.updated",
    scopeKey: "memory_systems",
    entityType: "memory_systems",
    entityId: slug,
    payload,
  });
}

export function emitSkillsUpdated(payload?: Record<string, unknown>): void {
  dispatch({
    type: "skills.updated",
    scopeKey: "skills",
    entityType: "skills",
    entityId: "all",
    payload,
  });
}

export function emitAgentsUpdated(payload?: Record<string, unknown>): void {
  dispatch({
    type: "agents.updated",
    scopeKey: "agents",
    entityType: "agents",
    entityId: "all",
    payload,
  });
}

export function emitProjectsUpdated(projectId: string, payload?: Record<string, unknown>): void {
  dispatch({
    type: "projects.updated",
    scopeKey: "projects",
    entityType: "projects",
    entityId: projectId,
    payload,
  });
}

export function emitContextConnectionsUpdated(projectIds: string[], payload?: Record<string, unknown>): void {
  dispatch({
    type: "context_connections.updated",
    scopeKey: "context_connections",
    entityType: "context_connections",
    entityId: "all",
    payload: { ...payload, projectIds },
  });
}

/**
 * Flowdown compiled-artifact runtime: one coarse invalidation event per run
 * transition. The UI listens for these and refetches `flow.runs.get` /
 * `flow.runs.events`.
 */
export function emitFlowRunUpdated(runId: string, workspaceId: string, payload?: Record<string, unknown>): void {
  dispatch({
    type: "flow.run.updated",
    scopeKey: `flow_run:${runId}`,
    entityType: "flow_run",
    entityId: runId,
    workspaceId,
    runId,
    payload,
  });
}

export function emitFlowRunCancelled(runId: string, workspaceId: string, payload?: Record<string, unknown>): void {
  dispatch({
    type: "flow.run.cancelled",
    scopeKey: `flow_run:${runId}`,
    entityType: "flow_run",
    entityId: runId,
    workspaceId,
    runId,
    payload,
  });
}
