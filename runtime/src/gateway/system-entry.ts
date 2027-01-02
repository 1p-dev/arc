import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Agent } from "@earendil-works/pi-agent-core";
import type { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { resolveSessionLane } from "../agents/pi-embedded-runner/lanes.js";
import { getActiveEmbeddedRunPassiveWriter } from "../agents/pi-embedded-runner/runs.js";
import { flushSessionManagerWithoutAssistant } from "../agents/pi-embedded-runner/session-manager-init.js";
import { acquireSessionWriteLock } from "../agents/session-write-lock.js";
import { REFUSAL_STAYS_SENTENCE } from "../canon/displacement.js";
import {
  ensureSessionTranscriptHeader,
  resolveAgentIdFromSessionKey,
  resolveMainSessionKeyFromConfig,
  resolveSessionFilePath,
  resolveSessionTranscriptFile,
  SessionStore,
  type SessionEntry,
} from "../config/sessions.js";
import { recordLoopHolder } from "../infra/loop-holders.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { enqueueCommandInLane } from "../process/command-queue.js";
import { formatModelFitRefusal } from "../sessions/model-fit-check.js";
import {
  buildSystemEntryMessage,
  formatSystemEntryText,
  type SystemEntryMeta,
  type SystemEntryType,
  type SystemSeverity,
  systemForwardingPolicy,
} from "../sessions/system-entry.js";
import { emitSessionTranscriptUpdate } from "../sessions/transcript-events.js";
import {
  findClientMessageInTranscriptTail,
  findIdempotentEntryInTranscriptTailSync,
} from "../sessions/transcript-idempotency.js";
import { getSessionTranscriptSeqForEntry } from "../sessions/transcript-seq.js";
import { damagedChatOf } from "./damaged-chat-refusal.js";
import { appendInjectedUserMessageToTranscript } from "./server-methods/chat-transcript-inject.js";
import { loadSessionEntry } from "./session-utils.lookup.js";
import type { SessionPatchModelRefusal } from "./sessions-patch.js";
import { prepareTranscriptForSystemEntryAppend } from "./transcript-warm.js";

const logSystemEntry = createSubsystemLogger("system-entry");

/** Provenance stamped on system entries so readers never treat them as end-user input. */
const SYSTEM_ENTRY_PROVENANCE = { kind: "internal_system" as const };

/**
 * Tail window scanned for the idempotency check. Every appendSystemEntry caller
 * uses a run-scoped key (`${runId}:system-error` / `:model-fallback` /
 * `:gateway-restart`, `tool-guard:${runId}`), so a *duplicate* of the same key
 * is always written by the same run that is retrying or double-firing -- it sits
 * within the last few entries, never a megabyte back. Scanning only the tail
 * avoids parsing a multi-MB transcript on every run failure (which, in a failure
 * loop, would otherwise be one whole-file read per failed run).
 */
/** True if the transcript already contains a message with this idempotency key.
 *  The window, the seek and the line scan live in
 *  `sessions/transcript-idempotency.ts`, which the outbound delivery mirror
 *  shares: the same question was answered twice, once bounded and once linear
 *  in the chat. Exported for direct testing and kept as a boolean because that
 *  is all this caller ever asked. */
export function transcriptHasIdempotencyKey(transcriptPath: string, idempotencyKey: string): boolean {
  return findIdempotentEntryInTranscriptTailSync(transcriptPath, idempotencyKey) !== undefined;
}

export type AppendSystemEntryResult = {
  ok: boolean;
  messageId?: string;
  error?: string;
};

export type AppendSystemEntryParams = {
  sessionKey: string;
  type: SystemEntryType;
  text: string;
  severity?: SystemSeverity;
  rollupKey?: string;
  modelContextLimit?: number;
  data?: Record<string, unknown>;
  idempotencyKey?: string;
  now?: number;
  /**
   * @deprecated System entries always reach the model. This input remains only
   * for source compatibility and is ignored.
   */
  forwardToModel?: boolean;
};

export type AppendSystemEntryToTranscriptParams = Omit<AppendSystemEntryParams, "sessionKey"> & {
  transcriptPath: string;
  /**
   * The session this transcript belongs to, when the caller already knows it.
   *
   * Passed straight to the live push. Without it every listener of
   * `emitSessionTranscriptUpdate` has to work the session out from the file
   * path, and that fallback walks the whole session index doing filesystem
   * syscalls -- 852-1252 ms at the tenant's 5788 sessions against 7-9 ms for
   * everything else this function does, and flat in the transcript's size,
   * which is what made 0.3.198's worst blocks notices on brand-new EMPTY
   * sessions. See `broadcastSessionKey` in `chat-transcript-inject.ts`.
   *
   * Must be the CANONICAL key -- `loadSessionEntry(...).canonicalKey`, which is
   * what the resolver would have returned. Omitted, the resolution is exactly
   * what it was.
   */
  sessionKey?: string;
};

export type AppendSystemEntryToSessionManagerParams = Omit<AppendSystemEntryParams, "sessionKey"> & {
  sessionManager: SessionManager;
  /** Keep the live agent state aligned with the transcript during an active run. */
  agent?: Agent;
  /** Unguarded appendMessage for mid-turn passive cards that must not flush pending tool calls. */
  rawAppendMessage?: SessionManager["appendMessage"];
  /** When set, flush if needed and emit the live transcript update for this session. */
  broadcastSessionKey?: string;
};

function findSystemEntryByIdempotencyKey(
  sessionManager: SessionManager,
  idempotencyKey: string,
): { id?: string } | undefined {
  const entries = sessionManager.getEntries();
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry.type === "message" && (entry.message as { idempotencyKey?: unknown }).idempotencyKey === idempotencyKey) {
      return { id: entry.id };
    }
  }
  return undefined;
}

/**
 * Append through a caller-owned live SessionManager. Mid-run emitters must use
 * this path instead of opening a second manager, otherwise the two writers can
 * fork the transcript parent chain. The optional live Agent receives the same
 * message so a continuation in this run sees the entry immediately.
 */
export function appendSystemEntryToSessionManager(
  params: AppendSystemEntryToSessionManagerParams,
): AppendSystemEntryResult {
  try {
    if (params.idempotencyKey) {
      const existing = findSystemEntryByIdempotencyKey(params.sessionManager, params.idempotencyKey);
      if (existing) {
        return { ok: true, ...(existing.id ? { messageId: existing.id } : {}) };
      }
    }

    const message = buildSystemEntryMessage({
      type: params.type,
      text: params.text,
      ...(params.severity ? { severity: params.severity } : {}),
      ...(params.rollupKey ? { rollupKey: params.rollupKey } : {}),
      ...(params.modelContextLimit !== undefined ? { modelContextLimit: params.modelContextLimit } : {}),
      ...(params.data ? { data: params.data } : {}),
      ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
      ...(params.now !== undefined ? { now: params.now } : {}),
    });
    const appended = params.rawAppendMessage
      ? params.rawAppendMessage(message)
      : params.sessionManager.appendMessage(message);
    const messageId = typeof appended === "string" ? appended : undefined;
    if (params.broadcastSessionKey) {
      const sessionFile = params.sessionManager.getSessionFile();
      if (sessionFile) {
        const seqBefore = messageId ? getSessionTranscriptSeqForEntry(params.sessionManager, messageId) : undefined;
        flushSessionManagerWithoutAssistant(params.sessionManager);
        const messageSeq =
          seqBefore ?? (messageId ? getSessionTranscriptSeqForEntry(params.sessionManager, messageId) : undefined);
        emitSessionTranscriptUpdate({
          sessionFile,
          sessionKey: params.broadcastSessionKey,
          message,
          ...(messageId ? { messageId } : {}),
          ...(messageSeq === undefined ? {} : { messageSeq }),
        });
      }
    }
    if (params.agent) {
      try {
        params.agent.state.messages = [...params.agent.state.messages, message];
      } catch (error) {
        // The durable transcript entry is already written, and it is the record
        // of truth (`docs/technical/runtime/sessions.md`: system entries need
        // durable transcript records, and the transcript stays append-only). So
        // do NOT discard it just because the live agent could
        // not be updated -- but do not swallow the divergence either, which is
        // what used to happen: the whole call returned {ok:false}, the caller
        // logged one warning, and the transcript and the running agent drifted
        // apart with nothing to show for it. pi 0.82 already changed this
        // object's shape once, so the mismatch will recur.
        return {
          ok: true,
          ...(typeof appended === "string" ? { messageId: appended } : {}),
          error: `transcript entry written but the live agent was not updated: ${
            error instanceof Error ? error.message : String(error)
          }`,
        };
      }
    }
    return {
      ok: true,
      ...(typeof appended === "string" ? { messageId: appended } : {}),
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Append through the canonical system-entry shape when the caller already
 * resolved the transcript and must avoid a second session lookup. */
export function appendSystemEntryToTranscript(params: AppendSystemEntryToTranscriptParams): AppendSystemEntryResult {
  const startedAt = Date.now();
  if (params.idempotencyKey && transcriptHasIdempotencyKey(params.transcriptPath, params.idempotencyKey)) {
    recordLoopHolder("system-entry:idempotent", Date.now() - startedAt);
    return { ok: true };
  }

  const meta: SystemEntryMeta = {
    type: params.type,
    severity: params.severity ?? "info",
    forwardToModel: systemForwardingPolicy(params.type).forwardToModel,
    ...(params.rollupKey ? { rollupKey: params.rollupKey } : {}),
    ...(params.modelContextLimit !== undefined ? { modelContextLimit: params.modelContextLimit } : {}),
    ...(params.data ? { data: params.data } : {}),
  };

  const appended = appendInjectedUserMessageToTranscript({
    transcriptPath: params.transcriptPath,
    message: formatSystemEntryText(params.text),
    provenance: SYSTEM_ENTRY_PROVENANCE,
    system: meta,
    // Named on the live push, never as `sessionKey` -- that one would opt this
    // entry into turn stamping and send it down the whole-file path.
    ...(params.sessionKey ? { broadcastSessionKey: params.sessionKey } : {}),
    // A system entry needs nothing from the middle of the transcript: no turn
    // stamp, no stamping session key, only the leaf to hang from (naming the
    // session for the live push above needs none of it). That makes it the one
    // writer that can take the bounded tail path, and the one that was paying
    // a whole-file parse on a monitor tick (0.3.194: 9016 ms cold, 1696 ms warm).
    tailAppend: true,
    ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
    ...(params.now !== undefined ? { now: params.now } : {}),
  });
  // This is the whole of the writer's synchronous work, and the name says which
  // of its two paths ran. The 196 lane could not close because a 873-1623 ms
  // block per burst window named no lane, and no instrument in the runtime could
  // attribute synchronous work outside the command queue. With this one it named
  // itself, its call site and its cause in a single string --
  // `system-entry:whole-file:sequence_seed_unavailable`, 1170 ms, which is the
  // reading that removed that fallback reason from the tail writer entirely.
  // The remaining names are the file-shape refusals, and each is worth seeing:
  // a tenant paying a whole-file parse per notice is a transcript to look at.
  recordLoopHolder(
    appended.tailFallbackReason ? `system-entry:whole-file:${appended.tailFallbackReason}` : "system-entry:tail",
    Date.now() - startedAt,
  );
  return appended;
}

/**
 * Append a system entry to a session's transcript: a typed, in-line record of a
 * system event (error, limit, restart, notice). The single, canonical way to
 * write one -- every emitter (chat error path, abort, model fallback, runtime
 * restart) goes through here so the shape, provenance, and forwarding policy
 * stay consistent.
 *
 * Stored as a `role: "user"` message with `internal_system` provenance and the
 * typed `playerOneSystem` metadata. Entries reach the model as labelled user-role
 * context in transcript order unless a keyed group explicitly opts into bounded
 * model history; UI visibility and durable storage are independent.
 *
 * No-ops (returning ok:false) when the session has no resolvable transcript on
 * disk yet -- a stray system event should not fabricate an empty conversation.
 */
export function appendSystemEntry(params: AppendSystemEntryParams): AppendSystemEntryResult {
  const { storePath, entry, canonicalKey } = loadSessionEntry(params.sessionKey);
  const sessionId = entry?.sessionId;
  if (!sessionId) {
    return { ok: false, error: "session id not resolved" };
  }

  let transcriptPath: string | null = null;
  try {
    const sessionsDir = storePath ? path.dirname(storePath) : undefined;
    transcriptPath = resolveSessionFilePath(
      sessionId,
      entry?.sessionFile ? { sessionFile: entry.sessionFile } : undefined,
      sessionsDir ? { sessionsDir } : undefined,
    );
  } catch {
    transcriptPath = null;
  }
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { ok: false, error: "transcript file not found" };
  }

  return appendSystemEntryToTranscript({
    transcriptPath,
    // The point query above already resolved it, so naming the session on the
    // live push costs nothing here and saves every listener a walk of the whole
    // session index.
    ...(canonicalKey ? { sessionKey: canonicalKey } : {}),
    type: params.type,
    text: params.text,
    ...(params.severity ? { severity: params.severity } : {}),
    ...(params.rollupKey ? { rollupKey: params.rollupKey } : {}),
    ...(params.modelContextLimit !== undefined ? { modelContextLimit: params.modelContextLimit } : {}),
    ...(params.data ? { data: params.data } : {}),
    ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
    ...(params.now !== undefined ? { now: params.now } : {}),
  });
}

/**
 * Append a boot-time operator notice, creating the main session if this profile
 * has never had one.
 *
 * The main session entry is created by its first turn, so a fresh install has
 * none -- and a fresh install is exactly where a boot notice matters most: a
 * new tenant whose channel credential fails to resolve at first start, or one
 * the watchdog has just recycled. `appendSystemEntry` refuses in that state and
 * the four installers each logged "session id not resolved" and carried on, so
 * the operator opened their chat to an empty room (#469).
 *
 * Creation is scoped to the CONFIGURED MAIN SESSION and nothing else. A key
 * that merely fails to resolve is left refused: a typo or a stale key must not
 * conjure a new chat.
 *
 * This is a boot-time sibling rather than a change to `appendSystemEntry`,
 * whose callers are synchronous, while every session-store write is async. It
 * ENSURES and then DELEGATES: the entry write itself goes through
 * `appendSystemEntry`, so there is one writer of system entries rather than a
 * twin that drifts.
 */
export async function appendBootSystemEntry(params: AppendSystemEntryParams): Promise<AppendSystemEntryResult> {
  try {
    await ensureMainSessionForBootNotice(params.sessionKey);
  } catch (error) {
    // Fail open: a notice must never affect boot. The delegate below still
    // refuses honestly if the session is genuinely absent.
    logSystemEntry.warn(
      `boot notice could not ensure the main session: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return appendSystemEntry(params);
}

/**
 * Give the configured main session a store entry and a transcript header when
 * it has neither. No-op for every other key, and for a main session that
 * already exists.
 */
async function ensureMainSessionForBootNotice(sessionKey: string): Promise<void> {
  const loaded = loadSessionEntry(sessionKey);
  const { storePath, entry, canonicalKey } = loaded;
  if (entry?.sessionId || damagedChatOf(loaded)) {
    return;
  }
  const mainKey = resolveMainSessionKeyFromConfig();
  if (canonicalKey !== mainKey && sessionKey.trim() !== mainKey) {
    return;
  }
  if (!storePath) {
    return;
  }
  const sessionId = randomUUID();
  const sessionsDir = path.dirname(storePath);
  const sessionFile = path.join(sessionsDir, `${sessionId}.jsonl`);
  await fs.promises.mkdir(sessionsDir, { recursive: true });
  await ensureSessionTranscriptHeader({ sessionFile, sessionId });
  await SessionStore.upsert(storePath, canonicalKey, {
    sessionId,
    sessionFile,
    updatedAt: Date.now(),
  });
}

/**
 * The transcript `appendSystemEntry` is about to open, or null when it will
 * refuse anyway. Read-only and cheap: a session-store point query plus a path
 * join, the same two steps the writer repeats a moment later.
 */
function resolveTranscriptPathForWarm(sessionKey: string): string | null {
  try {
    const { storePath, entry } = loadSessionEntry(sessionKey);
    if (!entry?.sessionId) {
      return null;
    }
    return resolveSessionFilePath(
      entry.sessionId,
      entry.sessionFile ? { sessionFile: entry.sessionFile } : undefined,
      storePath ? { sessionsDir: path.dirname(storePath) } : undefined,
    );
  } catch {
    return null;
  }
}

/**
 * Has this chat's transcript got a delivered message yet?
 *
 * For a writer whose entry belongs BENEATH a message that was handed to the
 * session-input queue a moment ago: the queue takes a message at once and its
 * row is written when its turn starts, so an entry appended straight away lands
 * above it. `clientMessageId` is the delivery's own key, which the row carries
 * (on the user row, or on the mid-turn message when it joined a running turn).
 * A chat or a transcript that cannot be found answers "not yet".
 */
export async function sessionTranscriptHasClientMessage(sessionKey: string, clientMessageId: string): Promise<boolean> {
  const transcriptPath = resolveTranscriptPathForWarm(sessionKey);
  return transcriptPath
    ? (await findClientMessageInTranscriptTail(transcriptPath, clientMessageId)) !== undefined
    : false;
}

/**
 * `appendSystemEntry`, with the transcript's cold read paid asynchronously
 * first. Use this from any `async` caller.
 *
 * The synchronous writer loads and parses the WHOLE transcript
 * (`SessionManager.open`), and on a long-lived session that is tens of
 * megabytes of read plus parse on the event loop. The parse has to be
 * synchronous; the read does not. See `transcript-warm.ts` for what the split
 * measured on the 0.3.194 tenant -- 9016 ms cold against 1696 ms warm, the same
 * call on the same file 1.7 seconds apart.
 *
 * Deliberately NOT the session lane: `changeSessionProjects` reaches this from
 * the `project` tool, which already runs inside the lane of the very session it
 * is moving, and queueing behind itself there is a deadlock. Callers that are
 * outside the lane should prefer `appendSystemEntryInSessionLane`, which uses
 * this underneath.
 */
export async function appendSystemEntryWarm(params: AppendSystemEntryParams): Promise<AppendSystemEntryResult> {
  const transcriptPath = resolveTranscriptPathForWarm(params.sessionKey);
  if (transcriptPath) {
    await prepareTranscriptForSystemEntryAppend(transcriptPath);
  }
  return appendSystemEntry(params);
}

/**
 * Queue a system entry behind any active work for the same session before
 * appending it through the canonical writer. Use this at asynchronous runtime
 * boundaries where another turn may still hold a live SessionManager. Callers
 * that already execute inside the session lane must use appendSystemEntry()
 * directly to avoid queueing behind themselves.
 */
export function appendSystemEntryInSessionLane(
  params: AppendSystemEntryParams,
  options?: {
    beforeTranscriptWrite?: () => void | Promise<void>;
    /**
     * Runs in the lane once the entry is written, before the next task queued behind it. Not combined with
     * `beforeTranscriptWrite`.
     */
    afterTranscriptWrite?: () => Promise<void>;
    /** Re-checked right before writing; returning false skips the write and `afterTranscriptWrite`. */
    shouldWrite?: () => boolean;
    /**
     * Write even though the runtime is draining. For the notices that exist
     * BECAUSE of the drain: without it they queue behind the very shutdown
     * they report and are rejected, which is how #546's interruption notice
     * was lost on its first live run.
     */
    allowWhileDraining?: boolean;
    /** Write directly through an active embedded run's live SessionManager when one owns this session. */
    allowActiveRun?: boolean;
  },
): Promise<AppendSystemEntryResult> {
  if (options?.allowActiveRun && !options.beforeTranscriptWrite) {
    const direct = getActiveEmbeddedRunPassiveWriter(params.sessionKey);
    const canonicalKey = direct ? undefined : loadSessionEntry(params.sessionKey).canonicalKey;
    const liveWriter = direct ?? (canonicalKey ? getActiveEmbeddedRunPassiveWriter(canonicalKey) : undefined);
    if (liveWriter) {
      if (options.shouldWrite && !options.shouldWrite()) {
        return Promise.resolve({ ok: true });
      }
      const broadcastSessionKey = direct ? params.sessionKey : canonicalKey;
      const written = appendSystemEntryToSessionManager({ ...params, broadcastSessionKey, ...liveWriter });
      return written.ok && options.afterTranscriptWrite
        ? options.afterTranscriptWrite().then(() => written)
        : Promise.resolve(written);
    }
  }
  const laneOptions = options?.allowWhileDraining ? { allowWhileDraining: true } : undefined;
  return enqueueCommandInLane(
    resolveSessionLane(params.sessionKey),
    async () => {
      if (!options?.beforeTranscriptWrite) {
        const transcriptPath = resolveTranscriptPathForWarm(params.sessionKey);
        if (transcriptPath) {
          await prepareTranscriptForSystemEntryAppend(transcriptPath);
        }
        if (options?.shouldWrite && !options.shouldWrite()) {
          return { ok: true };
        }
        const written = appendSystemEntry(params);
        if (written.ok) {
          await options?.afterTranscriptWrite?.();
        }
        return written;
      }
      const { storePath, entry, canonicalKey } = loadSessionEntry(params.sessionKey);
      const sessionId = entry?.sessionId;
      if (!sessionId) {
        return { ok: false, error: "session id not resolved" };
      }
      let transcriptPath: string;
      try {
        transcriptPath = resolveSessionFilePath(
          sessionId,
          entry?.sessionFile ? { sessionFile: entry.sessionFile } : undefined,
          storePath ? { sessionsDir: path.dirname(storePath) } : undefined,
        );
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
      const sessionLock = await acquireSessionWriteLock({ sessionFile: transcriptPath });
      try {
        await options.beforeTranscriptWrite();
        await prepareTranscriptForSystemEntryAppend(transcriptPath);
        return appendSystemEntryToTranscript({
          transcriptPath,
          ...(canonicalKey ? { sessionKey: canonicalKey } : {}),
          type: params.type,
          text: params.text,
          ...(params.severity ? { severity: params.severity } : {}),
          ...(params.rollupKey ? { rollupKey: params.rollupKey } : {}),
          ...(params.modelContextLimit !== undefined ? { modelContextLimit: params.modelContextLimit } : {}),
          ...(params.data ? { data: params.data } : {}),
          ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
          ...(params.now !== undefined ? { now: params.now } : {}),
        });
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      } finally {
        await sessionLock.release();
      }
    },
    laneOptions,
  );
}

/**
 * Append a system entry to a session that may not have taken a turn yet, in
 * its lane: its transcript is made, header only, when it has none, which
 * `appendSystemEntry` will not do. The session's row must exist: no row, no
 * entry, so a stray key never conjures a chat. For an entry that must be in
 * transcript order before the session's next, or first, turn: a refused model
 * pin, and what a session taking a position over took from its last holder
 * (`agents/team-chat/position-takeover.ts`).
 */
export function appendSystemEntryMakingTranscript(
  params: AppendSystemEntryParams & {
    sessionEntry?: SessionEntry;
    storePath?: string;
    agentId?: string;
    beforeTranscriptWrite?: () => void | Promise<void>;
  },
): Promise<AppendSystemEntryResult> {
  return enqueueCommandInLane(resolveSessionLane(params.sessionKey), async () => {
    const loaded = params.sessionEntry ? undefined : loadSessionEntry(params.sessionKey);
    const storePath = params.storePath ?? loaded?.storePath;
    const entry = params.sessionEntry ?? loaded?.entry;
    const sessionId = entry?.sessionId;
    if (!sessionId) {
      return { ok: false, error: "session id not resolved" };
    }

    let transcriptPath: string;
    try {
      const resolved = await resolveSessionTranscriptFile({
        sessionId,
        sessionKey: params.sessionKey,
        sessionEntry: entry,
        storePath,
        agentId: params.agentId ?? resolveAgentIdFromSessionKey(params.sessionKey),
      });
      transcriptPath = resolved.sessionFile;
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }

    // Acquire inside the try: taking the lock can itself fail (an unwritable
    // transcript directory, for one), and outside it that rejection escaped
    // this function's error boundary entirely. The caller awaits this, so it
    // threw past the UNAVAILABLE branch and skipped clearAcceptPending,
    // leaving a marker that shows a phantom queued turn. Dispatch was still
    // blocked either way; the caller just could not see why.
    let sessionLock: Awaited<ReturnType<typeof acquireSessionWriteLock>> | undefined;
    try {
      sessionLock = await acquireSessionWriteLock({ sessionFile: transcriptPath });
      await params.beforeTranscriptWrite?.();
      await ensureSessionTranscriptHeader({
        sessionFile: transcriptPath,
        sessionId,
        playerOneSessionVersion: entry.playerOneSessionVersion,
      });
      await prepareTranscriptForSystemEntryAppend(transcriptPath);
      return appendSystemEntryToTranscript({
        transcriptPath,
        // Only when this call did the point query itself. A caller that passed
        // its own `sessionEntry` gave no canonical key with it, and a raw key
        // is not one; that path keeps the resolver it has always used.
        ...(loaded?.canonicalKey ? { sessionKey: loaded.canonicalKey } : {}),
        type: params.type,
        text: params.text,
        ...(params.severity ? { severity: params.severity } : {}),
        ...(params.rollupKey ? { rollupKey: params.rollupKey } : {}),
        ...(params.modelContextLimit !== undefined ? { modelContextLimit: params.modelContextLimit } : {}),
        ...(params.data ? { data: params.data } : {}),
        ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
        ...(params.now !== undefined ? { now: params.now } : {}),
      });
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    } finally {
      await sessionLock?.release();
    }
  });
}

/** Persist a context-fit refusal in transcript order before the caller allows
 * the next turn to start. */
export async function appendModelFitRefusalSystemEntry(params: {
  sessionKey: string;
  /** A context-fit refusal, a pin refusal (provider arm #488, model arm
   * ruling 25), or an agent naming a model the catalogue does not carry --
   * one row shape. */
  refusal: SessionPatchModelRefusal;
  idempotencyKey?: string;
  sessionEntry?: SessionEntry;
  storePath?: string;
  agentId?: string;
  beforeTranscriptWrite?: () => void | Promise<void>;
}): Promise<AppendSystemEntryResult> {
  const { refusal, ...where } = params;
  // Every arm but the fit one carries its own finished sentence; the fit
  // arm is formatted from its numbers.
  const text = refusal.kind === "MODEL_TOO_SMALL" ? formatModelFitRefusal(refusal) : refusal.message;
  // The explainer on a refused switch: the refusal sentence already says
  // what and why with the remedy; canon adds what stays. No walk happened,
  // so there is no trace.
  // The card's own words, when the agent's leave the account's name out.
  const operatorText = "operatorMessage" in refusal ? refusal.operatorMessage : undefined;
  const why = `${operatorText ?? text} ${REFUSAL_STAYS_SENTENCE}`;
  return await appendSystemEntryMakingTranscript({
    ...where,
    type: "model-refused",
    text,
    severity: "warn",
    rollupKey: `model-refused:${refusal.candidate}`,
    data:
      refusal.kind === "MODEL_TOO_SMALL"
        ? {
            candidate: refusal.candidate,
            required: refusal.required,
            candidateContextWindow: refusal.candidateContextWindow,
            why,
          }
        : refusal.kind === "PROVIDER_SWITCHED_OFF"
          ? {
              candidate: refusal.candidate,
              provider: refusal.provider,
              reason: "provider_disabled",
              ...(operatorText ? { operatorText } : {}),
              why,
            }
          : refusal.kind === "MODEL_IGNORED"
            ? {
                candidate: refusal.candidate,
                reason: "model_ignored",
                ...(operatorText ? { operatorText } : {}),
                why,
              }
            : refusal.kind === "MODEL_NOT_IN_POOL"
              ? {
                  candidate: refusal.candidate,
                  reason: "model_not_in_pool",
                  ...(operatorText ? { operatorText } : {}),
                  why,
                }
              : refusal.kind === "MODEL_NOT_IN_CATALOGUE"
                ? { candidate: refusal.candidate, reason: "model_not_in_catalogue", why }
                : refusal.kind === "PROVIDER_NOT_CONNECTED"
                  ? { candidate: refusal.candidate, reason: "provider_not_connected", why }
                  : refusal.kind === "MODEL_NOT_ROUTABLE"
                    ? { candidate: refusal.candidate, reason: "model_not_routable", why }
                    : {
                        candidate: refusal.candidate,
                        reason: refusal.reason ?? "model_disabled",
                        ...(refusal.canBill !== undefined ? { canBill: refusal.canBill } : {}),
                        ...(operatorText ? { operatorText } : {}),
                        why,
                      },
  });
}
