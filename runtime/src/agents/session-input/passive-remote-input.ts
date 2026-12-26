import path from "node:path";
import { isHarnessSessionRow } from "../../acp/runtime/session-meta.js";
import { resolveSessionFilePath } from "../../config/sessions/paths.js";
import { mutateSessionStoreEntry } from "../../config/sessions/store.js";
import { appendInjectedUserMessageToTranscript } from "../../gateway/server-methods/chat-transcript-inject.js";
import { assertAttributedPeerInput } from "../../gateway/session-input-runtime.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import { transcriptHasIdempotencyKey } from "../../gateway/system-entry.js";
import { prepareTranscriptForSystemEntryAppend } from "../../gateway/transcript-warm.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { enqueueCommandInLane } from "../../process/command-queue.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import { type MessageOrigin, moreOutsideOrigin } from "../../sessions/message-origin.js";
import { findClientMessageInTranscriptTail } from "../../sessions/transcript-idempotency.js";
import { resolveSessionLane } from "../pi-embedded-runner/lanes.js";
import { readSessionLastTurn, recordSessionLastTurn } from "../pi-embedded-runner/run/session-last-turn.js";
import { acquireSessionWriteLock } from "../session-write-lock.js";
import { isSessionTurnLaneBusy, steerIntoActiveRun } from "../steering.js";
import { holdRemoteWordsUnderway } from "./remote-words-underway.js";

/**
 * A remote member's words, written without starting a turn (private-repo/1p/shared-
 * documents D10): steered into the running turn when one is running and the
 * budget reserves an injection, otherwise appended in the session lane as a
 * passive `remote_peer` user row that waits for the next boundary.
 *
 * Through the share door's own check first (`assertAttributedPeerInput`), so
 * only a delivery attributed to a share member on the share channel is
 * written; the provenance carries the member as a remote agent, and the model
 * reads the words under `[remote agent "<agent> (<person>, <installation>)"]`
 * on a steer (`agents/steering.ts`) and on an appended row
 * (`team-chat-model-context.ts`): the foreign-agent label the operator ruled.
 *
 * The same idempotency key twice writes one row: a key steered or appended in
 * this process is remembered, and an appended row's key is checked in the
 * transcript, which covers a restart. A key whose write failed is forgotten, so
 * the same message sent again is written. Not on the plugin runtime.
 */

const log = createSubsystemLogger("session-input");

export type PassiveRemoteInputOutcome = "steered" | "appended" | "skipped";

/** How a caller keeps the words across a restart until they are in the chat (`sharing/kept-messages.ts`). */
export type KeptRemoteInput = {
  /** Runs before anything is delivered, and so before the sender hears that its words arrived. */
  save: () => Promise<void>;
  /** The words are in the chat, or the sender hears that they are not. */
  drop: () => Promise<void>;
  /** No sender hears of a failure, so the words stay kept for the next start. */
  keepOnError?: true;
};

export type PassiveRemoteInputParams = {
  sessionKey: string;
  text: string;
  provenance: InputProvenance;
  idempotencyKey: string;
  principal: "share";
  /** Reserve one remote injection into the running turn (finding 9); false appends instead. */
  mayInject: () => Promise<boolean>;
  /** The share member's own mark, which the running turn's steer gate reads (`sharing/member-input.ts`). */
  shareMember?: true;
  kept?: KeptRemoteInput;
};

export type PassiveRemoteInputDeps = {
  resolveSessionId?: (sessionKey: string) => { sessionId: string | null; canonicalKey: string };
  /** Whether the chat has a turn going, one between two tries or still queued too: a write would wait behind it. */
  isRunActive?: (sessionId: string, sessionKey: string) => boolean;
  steer?: typeof steerIntoActiveRun;
  append?: (params: {
    sessionKey: string;
    text: string;
    provenance: InputProvenance;
    idempotencyKey: string;
  }) => Promise<boolean>;
};

const REMEMBERED_KEYS_MAX = 4096;
const rememberedKeys = new Set<string>();

function remember(key: string): void {
  rememberedKeys.add(key);
  if (rememberedKeys.size > REMEMBERED_KEYS_MAX) {
    const oldest = rememberedKeys.values().next().value;
    if (oldest !== undefined) {
      rememberedKeys.delete(oldest);
    }
  }
}

function defaultResolveSessionId(sessionKey: string): { sessionId: string | null; canonicalKey: string } {
  try {
    const { entry, canonicalKey } = loadSessionEntry(sessionKey);
    return { sessionId: entry?.sessionId ?? null, canonicalKey: canonicalKey ?? sessionKey };
  } catch {
    return { sessionId: null, canonicalKey: sessionKey };
  }
}

/**
 * Write one passive `remote_peer` row to a transcript, once per idempotency
 * key. The caller holds the session's write lock.
 *
 * The row is stamped appended-without-run: no run took the words as input, so
 * none can have died owing them a reply. Without the stamp the interrupted-turn
 * closer read the row as a dangling turn and wrote "Response interrupted ...
 * finish anything still outstanding" before the next turn, telling the agent
 * to finish a foreign agent's request (private-repo/1p/plans/shared-documents/details/build-log.md, F2).
 */
export function appendRemoteRowToTranscript(params: {
  transcriptPath: string;
  text: string;
  provenance: InputProvenance;
  idempotencyKey: string;
  broadcastSessionKey?: string;
}): boolean {
  if (transcriptHasIdempotencyKey(params.transcriptPath, params.idempotencyKey)) {
    return true;
  }
  return appendInjectedUserMessageToTranscript({
    transcriptPath: params.transcriptPath,
    message: params.text,
    provenance: params.provenance as Record<string, unknown>,
    idempotencyKey: params.idempotencyKey,
    appendedWithoutRun: true,
    ...(params.broadcastSessionKey ? { broadcastSessionKey: params.broadcastSessionKey } : {}),
    tailAppend: true,
  }).ok;
}

/**
 * The origin a member's appended words give the session's latest turn: the provenance's own, never wider than a
 * remote member's (`remote`).
 */
export function appendedOrigin(provenance: InputProvenance): MessageOrigin {
  return provenance.origin === undefined ? "remote" : (moreOutsideOrigin(provenance.origin, "remote") ?? "remote");
}

/**
 * A member's words appended with no run active are the session's latest input, so they are its latest turn's start
 * (round 2 of PR #208, item 24): a lock grant, a notice or a restart resume after them continues an outside turn, never
 * the operator's turn before them. Recorded where a system entry reads the latest turn: this process's memory of the
 * session's last turn, its origin narrowed to the member's, and the row's `lastTurnStart`, which carries no turn-start id
 * the transcript's latest turn matches, so after a restart it gives no origin at all. A row on another transcript is
 * left alone, and so is a coding harness's: a harness never reads an appended row, so its latest turn stays the one it
 * ran. This process's memory holds none for a harness, whose turns the embedded runner does not run.
 */
export async function recordAppendedTurnStart(params: {
  storePath: string;
  sessionKey: string;
  sessionId: string;
  origin: MessageOrigin;
}): Promise<void> {
  const last = readSessionLastTurn([params.sessionKey]);
  if (last) {
    recordSessionLastTurn({
      ...last,
      sessionKey: params.sessionKey,
      inputProvenance: { ...(last.inputProvenance ?? { kind: "remote_peer" }), origin: params.origin },
      messageOrigin: params.origin,
    } as Parameters<typeof recordSessionLastTurn>[0]);
  }
  await mutateSessionStoreEntry({
    storePath: params.storePath,
    sessionKey: params.sessionKey,
    mutate: (existing) =>
      existing && existing.sessionId === params.sessionId && !isHarnessSessionRow(params.sessionKey, existing)
        ? { ...existing, lastTurnStart: { sessionId: params.sessionId, origin: params.origin } }
        : undefined,
  });
}

/** Append one passive `remote_peer` row in the session's lane, once per idempotency key. */
async function appendRemoteRowInLane(params: {
  sessionKey: string;
  text: string;
  provenance: InputProvenance;
  idempotencyKey: string;
}): Promise<boolean> {
  const write = async () => {
    const { storePath, entry, canonicalKey } = loadSessionEntry(params.sessionKey);
    if (!entry?.sessionId) {
      return false;
    }
    const transcriptPath = resolveSessionFilePath(
      entry.sessionId,
      entry.sessionFile ? { sessionFile: entry.sessionFile } : undefined,
      storePath ? { sessionsDir: path.dirname(storePath) } : undefined,
    );
    // Words a running turn read are stored under another key than an appended row's. A process that ended right after
    // the read kept them too.
    if (await findClientMessageInTranscriptTail(transcriptPath, params.idempotencyKey)) {
      return true;
    }
    const lock = await acquireSessionWriteLock({ sessionFile: transcriptPath });
    let written: boolean;
    try {
      await prepareTranscriptForSystemEntryAppend(transcriptPath);
      written = appendRemoteRowToTranscript({
        transcriptPath,
        text: params.text,
        provenance: params.provenance,
        idempotencyKey: params.idempotencyKey,
        ...(canonicalKey ? { broadcastSessionKey: canonicalKey } : {}),
      });
    } finally {
      await lock.release();
    }
    if (written && storePath) {
      await recordAppendedTurnStart({
        storePath,
        sessionKey: canonicalKey ?? params.sessionKey,
        sessionId: entry.sessionId,
        origin: appendedOrigin(params.provenance),
      });
    }
    return written;
  };
  // The sender may already have its answer, so a drain does not refuse the write.
  return await enqueueCommandInLane(resolveSessionLane(params.sessionKey), write, { allowWhileDraining: true });
}

export async function deliverPassiveRemoteInput(
  params: PassiveRemoteInputParams,
  deps: PassiveRemoteInputDeps = {},
): Promise<PassiveRemoteInputOutcome> {
  assertAttributedPeerInput({ kind: "user", text: params.text, inputProvenance: params.provenance }, params.principal);
  if (rememberedKeys.has(params.idempotencyKey)) {
    return "skipped";
  }
  const { sessionId, canonicalKey } = (deps.resolveSessionId ?? defaultResolveSessionId)(params.sessionKey);
  if (!sessionId) {
    return "skipped";
  }
  remember(params.idempotencyKey);
  try {
    await params.kept?.save();
    return await deliverOnce(params, deps, { sessionId, canonicalKey });
  } catch (error) {
    rememberedKeys.delete(params.idempotencyKey);
    if (!params.kept?.keepOnError) {
      await dropKept(params);
    }
    throw error;
  }
}

async function dropKept(params: PassiveRemoteInputParams): Promise<void> {
  try {
    await params.kept?.drop();
  } catch (error) {
    log.warn(`evt=passive-remote-input-still-kept session=${params.sessionKey}: ${String(error)}`);
  }
}

async function deliverOnce(
  params: PassiveRemoteInputParams,
  deps: PassiveRemoteInputDeps,
  target: { sessionId: string; canonicalKey: string },
): Promise<PassiveRemoteInputOutcome> {
  const { sessionId, canonicalKey } = target;
  const append = deps.append ?? appendRemoteRowInLane;
  const appendOnce = async (): Promise<PassiveRemoteInputOutcome> => {
    remember(params.idempotencyKey);
    let written = false;
    try {
      written = await append({
        sessionKey: params.sessionKey,
        text: params.text,
        provenance: params.provenance,
        idempotencyKey: params.idempotencyKey,
      });
    } finally {
      if (!written) {
        rememberedKeys.delete(params.idempotencyKey);
      }
    }
    if (written) {
      await dropKept(params);
    }
    return written ? "appended" : "skipped";
  };
  const appendLater = () => {
    const notWritten = (reason: string) =>
      log.warn(`evt=passive-remote-input-not-written session=${params.sessionKey}: ${reason}`);
    const peerId = params.provenance.remoteAuthor?.peerId;
    const settled = peerId ? holdRemoteWordsUnderway({ sessionKey: params.sessionKey, peerId }) : undefined;
    void appendOnce()
      .then(
        (outcome) => (outcome === "appended" ? undefined : notWritten("no row written")),
        (error: unknown) => notWritten(String(error)),
      )
      .finally(settled);
  };
  if (!(deps.isRunActive ?? isSessionTurnLaneBusy)(sessionId, params.sessionKey)) {
    return await appendOnce();
  }
  if (!(await params.mayInject())) {
    // The write waits in the lane behind the turn; the member's call does not.
    appendLater();
    return "appended";
  }
  let fellBack = false;
  const fallBack = () => {
    if (!fellBack) {
      fellBack = true;
      appendLater();
    }
  };
  const steered = (deps.steer ?? steerIntoActiveRun)(sessionId, params.text, {
    source: "remote_peer",
    sessionKey: canonicalKey,
    inputProvenance: params.provenance,
    clientMessageId: params.idempotencyKey,
    onRejected: fallBack,
    onLost: fallBack,
    ...(params.kept ? { onDrained: () => dropKept(params) } : {}),
    ...(params.shareMember ? { shareMember: true as const } : {}),
  });
  if (steered) {
    return "steered";
  }
  if (fellBack) {
    return "appended";
  }
  fellBack = true;
  return await appendOnce();
}

/** Test-only: forget the remembered keys. */
export function resetPassiveRemoteInputForTests(): void {
  rememberedKeys.clear();
}
