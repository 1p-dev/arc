import type { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { buildGatewayInjectedAssistantMessage } from "../../gateway/server-methods/chat-transcript-inject.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { openSessionManagerOffLoop } from "../../sessions/session-manager-open.js";
import { emitSessionTranscriptUpdate } from "../../sessions/transcript-events.js";
import { installSessionTranscriptSeqTracker } from "../../sessions/transcript-seq.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { buildAbortNoticeSystemMeta } from "../abort-notice.js";
import { abortLogFields, describeAbortReason, type AbortReason } from "../abort-reason.js";
import { forgetSessionAbortByRun, recordSessionAbort } from "../session-abort-record.js";

const log = createSubsystemLogger("chat-abort-persistence");

export type ChatAbortPersistenceOrigin = "rpc" | "stop-command";

export type PendingChatAbortPersistence = {
  runId: string;
  sessionId: string;
  sessionKey: string;
  partialText?: string;
  abortOrigin: ChatAbortPersistenceOrigin;
  abortReason: AbortReason;
  queuedAt: number;
};

type AbortPersistenceSessionManager = Pick<SessionManager, "appendMessage">;

const PENDING_ABORT_PERSISTENCE_KEY = Symbol.for("player-one.pendingChatAbortPersistence");
const PERSISTED_ABORT_KEYS_KEY = Symbol.for("player-one.persistedChatAbortKeys");
const PENDING_ABORT_TTL_MS = 15 * 60_000;

/**
 * Model-facing text written when a newer operator message stops a running
 * embedded turn (`abortReason === "superseded"`). The chat UI renders its own
 * short line from the `playerOneSystem` abort marker (`ui/src/lib/abort-notice.ts`)
 * and never shows this prose; the next turn reads it through the transcript so
 * it knows the stopped turn will not restart on its own. Kept purely factual
 * (no imperative to inspect or finish the stopped turn) because `superseded`
 * covers any interrupted embedded turn — including untrusted prompts — and the
 * row remains in history after later turns have already moved on.
 */
const SUPERSEDED_ABORT_NOTICE_TEXT =
  "[Response interrupted: Replaced by a newer message. " +
  "The turn above was stopped and will not be restarted automatically.]";

function pendingStore(): Map<string, PendingChatAbortPersistence> {
  return resolveGlobalSingleton(PENDING_ABORT_PERSISTENCE_KEY, () => new Map<string, PendingChatAbortPersistence>());
}

function persistedKeys(): Map<string, number> {
  return resolveGlobalSingleton(PERSISTED_ABORT_KEYS_KEY, () => new Map<string, number>());
}

function pruneExpiredPendingAborts(now = Date.now()): void {
  const store = pendingStore();
  for (const [runId, pending] of store) {
    if (now - pending.queuedAt > PENDING_ABORT_TTL_MS) {
      store.delete(runId);
    }
  }
  const keys = persistedKeys();
  for (const [key, persistedAt] of keys) {
    if (now - persistedAt > PENDING_ABORT_TTL_MS) {
      keys.delete(key);
    }
  }
}

/**
 * Capture the durable part of a user Stop before aborting the live controller.
 *
 * The runtime request handler only records this small in-memory value. The
 * embedded runner consumes it through the SessionManager it already owns while
 * unwinding, preserving the transcript parent chain without reopening or
 * rereading the transcript on the runtime event loop.
 */
export function queuePendingChatAbortPersistence(params: Omit<PendingChatAbortPersistence, "queuedAt">): void {
  const runId = params.runId.trim();
  const sessionId = params.sessionId.trim();
  const sessionKey = params.sessionKey.trim();
  if (!runId || !sessionId || !sessionKey) {
    return;
  }
  pruneExpiredPendingAborts();
  // The same stop asked for again before the run has unwound keeps its first time, so it is still one stop.
  const sameStop = pendingStore().get(runId);
  pendingStore().set(runId, {
    ...params,
    runId,
    sessionId,
    sessionKey,
    queuedAt: sameStop?.queuedAt ?? Date.now(),
  });
  // The transcript notice this queues is for the person reading the chat. The
  // session-keyed record beside it is for the job layer, which otherwise has
  // no way to tell an operator stop from a worker that died quietly.
  recordSessionAbort({ sessionKey, runId, reason: params.abortReason });
}

export function discardPendingChatAbortPersistence(runId: string): void {
  const normalized = runId.trim();
  if (normalized) {
    pendingStore().delete(normalized);
    forgetSessionAbortByRun(normalized);
  }
}

/**
 * One stop of one run: what its notice is written once by. Keyed by the stop as well as the run, since a scheduled
 * task's runs in a chat share one run id (the session's id, `cron/isolated-agent/run.ts`): keyed by the run alone, the
 * second stop of that chat's scheduled run within the 15 minutes the key is kept wrote no line (mai, 27 Nov 2026 01:19).
 */
function stopKeyOf(pending: PendingChatAbortPersistence): string {
  return `${pending.runId}:${pending.queuedAt}`;
}

function appendIfMissing(params: {
  sessionManager: AbortPersistenceSessionManager;
  sessionFile: string;
  sessionKey: string;
  idempotencyKey: string;
  message: ReturnType<typeof buildGatewayInjectedAssistantMessage>;
}): void {
  if (persistedKeys().has(params.idempotencyKey)) {
    return;
  }
  const messageId = params.sessionManager.appendMessage(
    params.message as Parameters<AbortPersistenceSessionManager["appendMessage"]>[0],
  );
  persistedKeys().set(params.idempotencyKey, Date.now());
  emitSessionTranscriptUpdate({
    sessionFile: params.sessionFile,
    sessionKey: params.sessionKey,
    message: params.message,
    ...(typeof messageId === "string" ? { messageId } : {}),
  });
}

/**
 * Whether the run now unwinding is the one the stop was asked of.
 *
 * A chat's first turn is registered for Stop before its session exists, so the
 * gateway records the run's id where the session's id belongs (`chat.send` and
 * the `agent` RPC both do). The session that run goes on to create has an id
 * the stop never saw, and matched on the id alone such a stop wrote no notice.
 * It is matched on the chat's key instead, so it still cannot be written into
 * another chat's transcript.
 */
function stopIsForThisRun(
  pending: PendingChatAbortPersistence,
  run: { sessionId: string; sessionKey?: string },
): boolean {
  if (pending.sessionId === run.sessionId) {
    return true;
  }
  const sessionWasUnknown = pending.sessionId === pending.runId;
  const runKey = run.sessionKey?.trim().toLowerCase();
  return sessionWasUnknown && runKey !== undefined && runKey === pending.sessionKey.toLowerCase();
}

/**
 * Persist a queued Stop through the caller-owned live SessionManager.
 *
 * This function performs no file open and no transcript read. A small
 * process-local key set provides same-run idempotency.
 */
export function persistPendingChatAbortToSessionManager(params: {
  runId: string;
  sessionId: string;
  /** The key of the chat the run belongs to, when the caller holds it. */
  sessionKey?: string;
  sessionFile: string;
  sessionManager: AbortPersistenceSessionManager;
}): boolean {
  pruneExpiredPendingAborts();
  const runId = params.runId.trim();
  const pending = pendingStore().get(runId);
  if (!pending) {
    return false;
  }
  if (!stopIsForThisRun(pending, params)) {
    // A stop with no notice reads, in the chat, as a reply that simply ended.
    log.info(
      `chat.abort notice not written: ${abortLogFields(pending.abortReason, {
        runId: pending.runId,
        sessionId: params.sessionId,
        sessionKey: pending.sessionKey,
        origin: pending.abortOrigin,
        detail: `queued-for-session=${pending.sessionId}`,
      })}`,
    );
    return false;
  }

  try {
    if (pending.partialText?.trim()) {
      // The partial reply stays the run's: a client's Stop of the same run sent again is written once.
      const idempotencyKey = `${pending.runId}:assistant`;
      appendIfMissing({
        sessionManager: params.sessionManager,
        sessionFile: params.sessionFile,
        sessionKey: pending.sessionKey,
        idempotencyKey,
        message: buildGatewayInjectedAssistantMessage({
          message: pending.partialText,
          idempotencyKey,
          abortMeta: {
            aborted: true,
            origin: pending.abortOrigin,
            runId: pending.runId,
          },
        }),
      });
    }

    const reason = pending.abortReason;
    const noticeMessage =
      reason === "user_stop"
        ? "[Response interrupted by user]"
        : reason === "superseded"
          ? SUPERSEDED_ABORT_NOTICE_TEXT
          : `[Response interrupted: ${describeAbortReason(reason)}]`;
    const noticeIdempotencyKey = `${stopKeyOf(pending)}:abort-notice`;
    // The chat draws its line from this marker, and its time from the moment
    // the stop was asked for, not from the notice's words.
    const abortSystemMeta = buildAbortNoticeSystemMeta({
      reason,
      severity: "info",
      interruptedAt: pending.queuedAt,
    });
    appendIfMissing({
      sessionManager: params.sessionManager,
      sessionFile: params.sessionFile,
      sessionKey: pending.sessionKey,
      idempotencyKey: noticeIdempotencyKey,
      message: buildGatewayInjectedAssistantMessage({
        message: noticeMessage,
        idempotencyKey: noticeIdempotencyKey,
        system: abortSystemMeta,
      }),
    });
    log.info(
      `chat.abort notice: ${abortLogFields(reason, {
        runId: pending.runId,
        sessionId: pending.sessionId,
        sessionKey: pending.sessionKey,
        origin: pending.abortOrigin,
      })}`,
    );
    pendingStore().delete(runId);
    return true;
  } catch (error) {
    log.warn(`chat.abort live transcript append failed: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

/**
 * `persistPendingChatAbortToSessionManager` for a turn that ends with no attempt running, so none holds the transcript
 * open. It is opened off the event loop, and only when a Stop of this run waits to be written.
 */
export async function persistPendingChatAbortToTranscript(
  params: Omit<Parameters<typeof persistPendingChatAbortToSessionManager>[0], "sessionManager">,
): Promise<boolean> {
  pruneExpiredPendingAborts();
  if (!pendingStore().has(params.runId.trim())) {
    return false;
  }
  try {
    const { manager } = await openSessionManagerOffLoop(params.sessionFile, "chat-abort:session-load");
    installSessionTranscriptSeqTracker(manager);
    return persistPendingChatAbortToSessionManager({ ...params, sessionManager: manager });
  } catch (error) {
    log.warn(`chat.abort transcript open failed: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

export const __testing = {
  reset(): void {
    pendingStore().clear();
    persistedKeys().clear();
  },
  peek(runId: string): PendingChatAbortPersistence | undefined {
    return pendingStore().get(runId);
  },
};
