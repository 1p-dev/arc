import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { flushSessionManagerWithoutAssistant } from "../../agents/pi-embedded-runner/session-manager-init.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { APPENDED_WITHOUT_RUN_FIELD } from "../../sessions/appended-without-run.js";
import { HARNESS_REFUSAL_FIELD } from "../../sessions/harness-refusal-row.js";
import { SCHEDULED_TASK_POST_FIELD } from "../../sessions/scheduled-task-post.js";
import { emitSessionTranscriptUpdate } from "../../sessions/transcript-events.js";
import { refuseTranscriptLink } from "../../sessions/transcript-file.js";
import { getSessionTranscriptSeqForEntry, installSessionTranscriptSeqTracker } from "../../sessions/transcript-seq.js";
import { appendTranscriptEntryByTail, type TailAppendFallbackReason } from "../../sessions/transcript-tail-append.js";
import { readTranscriptTailBranch, type TailBranchFallbackReason } from "../../sessions/transcript-tail-branch.js";
import { stampExternalUserMessageTurn, TURN_TAIL_ENTRY_LIMIT } from "../../sessions/turn-stamping.js";

/**
 * The fallback from the bounded tail write to the whole-file `SessionManager`
 * path was silent: no line, no counter, and every refusal reason unobservable
 * from outside the process. The 0.3.195 shakedown was asked to count the falls
 * back and had to report "0 by structure, not by measurement" -- a dead search
 * that reads exactly like a clean result (abnormality N6). One info line,
 * naming the reason, so the next reading counts something real.
 */
const logTranscriptTail = createSubsystemLogger("transcript-tail");

type AppendMessageArg = Parameters<SessionManager["appendMessage"]>[0];

export type GatewayInjectedAbortMeta = {
  aborted: true;
  origin: "rpc" | "stop-command";
  runId: string;
};

export type GatewayInjectedTranscriptAppendResult = {
  ok: boolean;
  messageId?: string;
  message?: Record<string, unknown>;
  error?: string;
  /**
   * Set when a `tailAppend` caller was refused by the bounded writer and this
   * entry went through `SessionManager.open` -- the whole-file read and parse
   * the tail path exists to avoid. Returned rather than only logged because the
   * one caller that pays it on a hot path (`appendSystemEntryToTranscript`)
   * charges the loop time to a holder named after this reason, and an info line
   * in a log the tenant keeps at warn is not something anybody can count.
   */
  tailFallbackReason?: TailAppendFallbackReason;
};

/**
 * Build the message body for a gateway-injected assistant transcript entry.
 * Shared by the file-path writer below and callers that already hold a live
 * SessionManager (e.g. the embedded runner's interrupted-turn closer) so the
 * injected shape stays identical everywhere.
 */
export function buildGatewayInjectedAssistantMessage(params: {
  message: string;
  label?: string;
  idempotencyKey?: string;
  abortMeta?: GatewayInjectedAbortMeta;
  /** Typed system-entry metadata stored under `playerOneSystem` (see sessions/system-entry.ts). */
  system?: Record<string, unknown>;
  /** A remote live voice line's record, stored under `remoteLiveVoice` (see voice/remote-live-voice.ts). */
  remoteLiveVoice?: Record<string, unknown>;
  /** The scheduled task whose answer this is: its mark, under `SCHEDULED_TASK_POST_FIELD`. */
  scheduledTask?: Record<string, unknown>;
  /** The model that did write it, when one did: a coding harness's reply on the `chat.send` path. */
  model?: { provider: string; model: string };
  /** Arc's sentence on a message a coding harness refused: its mark, under `HARNESS_REFUSAL_FIELD`. */
  harnessRefusal?: boolean;
  now?: number;
}): AppendMessageArg & Record<string, unknown> {
  const now = params.now ?? Date.now();
  const labelPrefix = params.label ? `[${params.label}]\n\n` : "";
  const usage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0,
    },
  };
  return {
    role: "assistant",
    content: [{ type: "text", text: `${labelPrefix}${params.message}` }],
    timestamp: now,
    // Pi stopReason is a strict enum; this is not model output, but we still store it as a
    // normal assistant message so it participates in the session parentId chain.
    stopReason: "stop",
    usage,
    // Make these explicit so downstream tooling never treats this as model output.
    api: "openai-responses",
    provider: params.model?.provider ?? "player-one",
    model: params.model?.model ?? "gateway-injected",
    ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
    ...(params.abortMeta
      ? {
          playerOneAbort: {
            aborted: true,
            origin: params.abortMeta.origin,
            runId: params.abortMeta.runId,
          },
        }
      : {}),
    ...(params.system ? { playerOneSystem: params.system } : {}),
    ...(params.remoteLiveVoice ? { remoteLiveVoice: params.remoteLiveVoice } : {}),
    ...(params.scheduledTask ? { [SCHEDULED_TASK_POST_FIELD]: params.scheduledTask } : {}),
    ...(params.harnessRefusal ? { [HARNESS_REFUSAL_FIELD]: true } : {}),
  };
}

export function appendInjectedAssistantMessageToTranscript(params: {
  transcriptPath: string;
  message: string;
  label?: string;
  idempotencyKey?: string;
  abortMeta?: GatewayInjectedAbortMeta;
  /** Typed system-entry metadata stored under `playerOneSystem` (see sessions/system-entry.ts). */
  system?: Record<string, unknown>;
  /** A remote live voice line's record, stored under `remoteLiveVoice` (see voice/remote-live-voice.ts). */
  remoteLiveVoice?: Record<string, unknown>;
  /** The scheduled task whose answer this is: its mark, under `SCHEDULED_TASK_POST_FIELD`. */
  scheduledTask?: Record<string, unknown>;
  /** The model that did write it, when one did (`buildGatewayInjectedAssistantMessage`). */
  model?: { provider: string; model: string };
  /** Arc's sentence on a message a coding harness refused (`buildGatewayInjectedAssistantMessage`). */
  harnessRefusal?: boolean;
  /**
   * The session this transcript belongs to, named on the live push only.
   *
   * Exactly the field of the same name on the user injector below, and for the
   * same measured reason: without it every listener of
   * `emitSessionTranscriptUpdate` resolves the key by loading the combined
   * session store and `realpathSync`-ing a candidate path per key, measured on
   * this box at 852-1252 ms per call against 7-9 ms for the whole rest of an
   * append. A caller that already holds the key passes it; one that does not is
   * unchanged. It matters most for a writer on a REPEATING path -- the A2A
   * projection appends one of these per remote reply.
   *
   * Give the CANONICAL key (`loadSessionEntry(...).canonicalKey`).
   */
  broadcastSessionKey?: string;
  now?: number;
}): GatewayInjectedTranscriptAppendResult {
  const messageBody = buildGatewayInjectedAssistantMessage(params);

  // IMPORTANT: the entry must be attached to the current leaf via parentId. A
  // raw jsonl append breaks the parent chain and can hide compaction summaries
  // from context. The bounded writer does keep the chain -- the leaf it reads
  // from the tail is the one pi's `_buildIndex` would have picked -- which is
  // why it can stand in for the whole-file open here, unconditionally: an
  // injected assistant entry is never turn-stamped and needs nothing from the
  // middle of the transcript.
  let tailFallbackReason: TailAppendFallbackReason | undefined;
  try {
    const appended = appendTranscriptEntryByTail({
      transcriptPath: params.transcriptPath,
      message: messageBody,
      // This append is broadcast as `session.message`, and the payload's
      // `messageSeq` is what the UI orders live messages by and what the SSE
      // history stream waits on. Before this writer existed the site always
      // opened a SessionManager and therefore always had a sequence; an
      // unseeded append here is a changed event contract, not a lost
      // accelerator.
      requireSeed: true,
      onFallback: (reason) => {
        tailFallbackReason = reason;
        logTranscriptTail.info(
          `assistant inject fell back to the SessionManager path: reason=${reason} ` +
            `transcript=${path.basename(params.transcriptPath)}`,
        );
      },
    });
    if (appended) {
      if (!appended.seeded) {
        logTranscriptTail.info(
          `assistant inject appended without a sequence seed: transcript=${path.basename(params.transcriptPath)}`,
        );
      }
      emitSessionTranscriptUpdate({
        sessionFile: params.transcriptPath,
        ...(params.broadcastSessionKey ? { sessionKey: params.broadcastSessionKey } : {}),
        message: messageBody,
        messageId: appended.entryId,
        ...(appended.messageSeq === undefined ? {} : { messageSeq: appended.messageSeq }),
      });
      return { ok: true, messageId: appended.entryId, message: messageBody };
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  try {
    refuseTranscriptLink(params.transcriptPath);
    // turn-path: whole-read allowed because this IS the named fallback for the
    // bounded writer above: a transcript it refused (an older session version
    // pi would migrate, a file mid-write, a leaf it could not read) is one only
    // `SessionManager` can place an entry in correctly, and the reason it
    // refused is on the line logged above.
    const sessionManager = SessionManager.open(params.transcriptPath);
    installSessionTranscriptSeqTracker(sessionManager);
    const messageId = sessionManager.appendMessage(messageBody);
    const messageSeq = getSessionTranscriptSeqForEntry(sessionManager, messageId);
    emitSessionTranscriptUpdate({
      sessionFile: params.transcriptPath,
      ...(params.broadcastSessionKey ? { sessionKey: params.broadcastSessionKey } : {}),
      message: messageBody,
      messageId,
      ...(messageSeq === undefined ? {} : { messageSeq }),
    });
    return {
      ok: true,
      messageId,
      message: messageBody,
      ...(tailFallbackReason ? { tailFallbackReason } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      ...(tailFallbackReason ? { tailFallbackReason } : {}),
    };
  }
}

/**
 * Persist an inbound user turn that the embedded runner never gets a chance to
 * store. Slash commands (/compact, /model, ...) are intercepted by the command
 * layer and return without starting an agent run, so the Pi runner -- which is
 * what normally writes the user message -- never sees them. Without this the
 * UI's optimistic copy is the only record and it vanishes on the next history
 * fetch. Uses SessionManager (not raw jsonl) for the same parentId-chain reason
 * as the assistant variant above.
 */
export function appendInjectedUserMessageToTranscript(params: {
  transcriptPath: string;
  /** Canonical session key for shared external-user turn stamping. */
  sessionKey?: string;
  message: string;
  idempotencyKey?: string;
  clientMessageId?: string;
  mediaFields?: Record<string, unknown>;
  /** Input provenance (e.g. { kind: "internal_system" }) so readers don't treat this as end-user input. */
  provenance?: Record<string, unknown>;
  /** Incoming team-chat envelope metadata when persisting a teammate's message. */
  teamChat?: Record<string, unknown>;
  /** Typed system-entry metadata stored under `playerOneSystem` (see sessions/system-entry.ts). */
  system?: Record<string, unknown>;
  /** A remote live voice line's record, stored under `remoteLiveVoice` (see voice/remote-live-voice.ts). */
  remoteLiveVoice?: Record<string, unknown>;
  /**
   * The row waits for the next run as context and is no run's input, so it is
   * stamped `playerOneAppendedWithoutRun` and the interrupted-turn closer walks
   * past it (`sessions/appended-without-run.ts`). A share member's words
   * appended between turns are such a row.
   */
  appendedWithoutRun?: boolean;
  now?: number;
  /**
   * The session this transcript belongs to, named on the live push only.
   *
   * SEPARATE from `sessionKey` above, which opts the entry into external-user
   * turn stamping and therefore disqualifies the bounded tail path. This one
   * carries no such meaning: it is the answer to the question every listener of
   * `emitSessionTranscriptUpdate` asks first, and can only be given by a caller
   * that already knows it.
   *
   * WHY IT MATTERS. The two gateway listeners (`gateway/server.impl.ts:1482`
   * and `:1499`) both begin
   * `update.sessionKey ?? resolveSessionKeyForTranscriptFile(update.sessionFile)`,
   * and that fallback loads the COMBINED session store and then walks every key
   * in it, building candidate transcript paths and `realpathSync`-ing each, to
   * work out which session owns this file. It is O(session index) x one
   * filesystem syscall: measured on this box at 5788 sessions, 852-1252 ms per
   * call, against 7-9 ms for the whole rest of a system-entry append -- and
   * flat in the transcript's size, which is why 0.3.198's worst blocks were
   * notices on brand-new EMPTY sessions (shakedown-198, N3: six `setProject`
   * calls at 1404-6009 ms, every one of them a `system-entry:tail` hold of the
   * same size).
   *
   * Every writer that holds a session key already passes one
   * (`agents/session-tool-result-guard.ts`, `run/attempt.thread-helpers.ts`),
   * which is why the per-turn path never showed this and the system-entry path
   * did.
   *
   * Give the CANONICAL key (`loadSessionEntry(...).canonicalKey`), which is
   * what the resolver returns; a raw key can differ from it (a legacy
   * mixed-case `agent:main:MAIN` resolves to `agent:main:main`).
   */
  broadcastSessionKey?: string;
  /**
   * This caller accepts an append placed WITHOUT a sequence seed.
   *
   * It no longer gates the bounded writer -- the turn stamp now reads a bounded
   * tail branch (`sessions/transcript-tail-branch.ts`), so every caller takes
   * the bounded path and only a refusal reaches `SessionManager`. What it still
   * carries is the narrower permission it was really granting: the 0.3.196
   * system-entry decision that a notice must not hold the event loop to learn a
   * raw sequence, since the raw sequence is a count from the start of the file
   * and there is no cheap way to it.
   *
   * Every other caller's append is broadcast as `session.message` with a
   * `messageSeq` the UI orders by and the SSE history stream waits on, so they
   * take the whole-file path when the seed is missing rather than emit without
   * one. Ignored when a `sessionKey` is present: a keyed inject never shipped
   * unseeded.
   */
  tailAppend?: boolean;
}): GatewayInjectedTranscriptAppendResult {
  const now = params.now ?? Date.now();
  const messageBody: AppendMessageArg & Record<string, unknown> = {
    role: "user",
    content: params.message,
    timestamp: now,
    ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
    ...(params.clientMessageId && { clientMessageId: params.clientMessageId }),
    ...params.mediaFields,
    ...(params.provenance ? { provenance: params.provenance } : {}),
    ...(params.teamChat ? { teamChat: params.teamChat } : {}),
    ...(params.system ? { playerOneSystem: params.system } : {}),
    ...(params.remoteLiveVoice ? { remoteLiveVoice: params.remoteLiveVoice } : {}),
    ...(params.appendedWithoutRun ? { [APPENDED_WITHOUT_RUN_FIELD]: true } : {}),
  };

  let tailFallbackReason: TailAppendFallbackReason | TailBranchFallbackReason | undefined;

  // The stamp was what forced the whole-file open, not the append. It walks the
  // leaf's parent chain for at most `TURN_TAIL_ENTRY_LIMIT` entries
  // (`sessions/turn-stamping.ts`), and `readTranscriptTailBranch` answers that
  // walk from a bounded window -- growing it until the walk is provably
  // complete, and refusing rather than answering from a short chain, because a
  // truncated walk silently misses an idempotency key that is really there.
  // Only a refusal now reaches `SessionManager`.
  // The 0.3.196 system-entry opt-in, and only that: those callers pass
  // `tailAppend` and have shipped unseeded appends since. A keyed inject never
  // did, so it is not covered by it.
  const acceptsUnseededAppend = Boolean(params.tailAppend) && !params.sessionKey;

  let stampedMessageBody: AppendMessageArg & Record<string, unknown> = messageBody;
  let stampReady = !params.sessionKey;
  if (params.sessionKey) {
    const branch = readTranscriptTailBranch({
      transcriptPath: params.transcriptPath,
      maxEntries: TURN_TAIL_ENTRY_LIMIT,
    });
    if ("reader" in branch) {
      stampedMessageBody = stampExternalUserMessageTurn({
        sessionManager: branch.reader,
        sessionKey: params.sessionKey,
        message: messageBody,
      }) as AppendMessageArg & Record<string, unknown>;
      stampReady = true;
    } else {
      tailFallbackReason = branch.refused;
      logTranscriptTail.info(
        `user inject fell back to the SessionManager path for the turn stamp: reason=${branch.refused} ` +
          `transcript=${path.basename(params.transcriptPath)}`,
      );
    }
  }

  if (stampReady) {
    try {
      const appended = appendTranscriptEntryByTail({
        transcriptPath: params.transcriptPath,
        message: stampedMessageBody,
        // Same event contract as the assistant variant, with one exception that
        // predates this lane: the system-entry callers opted into the bounded
        // writer in 0.3.196 precisely so that a notice would not hold the loop
        // for 1170 ms to learn a sequence, and they already ship without one.
        // Everyone else always had a sequence and keeps it.
        requireSeed: !acceptsUnseededAppend,
        onFallback: (reason) => {
          tailFallbackReason = reason;
          // The transcript's own file name only: the path carries the state
          // directory, which differs per host and is never a log's business.
          logTranscriptTail.info(
            `fell back to the SessionManager path: reason=${reason} transcript=${path.basename(params.transcriptPath)}`,
          );
        },
      });
      if (appended) {
        if (!appended.seeded) {
          // Counted for the same reason as the falls back: the seed is how a
          // reader learns an entry's sequence without rescanning, and an
          // unseeded append is the runtime saying it lost that accelerator
          // to a concurrent writer. It is the cheap outcome, not a failure --
          // the expensive one is the whole-file path this replaced.
          logTranscriptTail.info(
            `appended without a sequence seed: transcript=${path.basename(params.transcriptPath)}`,
          );
        }
        emitSessionTranscriptUpdate({
          sessionFile: params.transcriptPath,
          ...(params.broadcastSessionKey ? { sessionKey: params.broadcastSessionKey } : {}),
          message: stampedMessageBody,
          messageId: appended.entryId,
          ...(appended.messageSeq === undefined ? {} : { messageSeq: appended.messageSeq }),
        });
        return { ok: true, messageId: appended.entryId, message: stampedMessageBody };
      }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  try {
    refuseTranscriptLink(params.transcriptPath);
    // turn-path: whole-read allowed because this IS the named fallback: the
    // bounded stamp reader or the bounded writer above refused this transcript
    // (an older session version pi would migrate, a file mid-write, a branch
    // that outran the tail window), and the reason is on the line logged there.
    // `SessionManager` handles all of it, and `flushSessionManagerWithoutAssistant`
    // below is the one thing only it can do -- persist a first user message on a
    // transcript that has no assistant entry yet, which the direct append above
    // does not need because it writes to the file itself.
    const sessionManager = SessionManager.open(params.transcriptPath);
    installSessionTranscriptSeqTracker(sessionManager);
    // `stampedMessageBody`, NOT `messageBody`. Reaching here after the bounded
    // stamp already ran -- the branch read fine and the WRITE was refused -- a
    // second allocation would burn the number the first one took and leave a
    // gap in the session's turns. `allocateTurnNo` reuses a stamp it finds on
    // the message (`existingTurnNo`), so handing it the stamped body makes the
    // second call idempotent. When the stamp did not run, this is the
    // unstamped body and the call is what it always was.
    stampedMessageBody = stampExternalUserMessageTurn({
      sessionManager,
      sessionKey: params.sessionKey,
      message: stampedMessageBody,
    }) as AppendMessageArg & Record<string, unknown>;
    const messageId = sessionManager.appendMessage(stampedMessageBody);
    // Read the sequence BEFORE the flush, and only fall back to reading it
    // after. `flushSessionManagerWithoutAssistant` rewrites the whole file and
    // marks the tracker as having done so, and on a transcript with no
    // assistant entry yet -- a brand-new session, the only shape that flush
    // fires on -- the tracker did not always come back from that, so the
    // broadcast went out without a `messageSeq` the UI orders by. The rewrite
    // changes neither the order nor the count of entries, so the number read
    // before it is the number the entry has.
    const seqBeforeFlush = getSessionTranscriptSeqForEntry(sessionManager, messageId);
    flushSessionManagerWithoutAssistant(sessionManager);
    const messageSeq = seqBeforeFlush ?? getSessionTranscriptSeqForEntry(sessionManager, messageId);
    emitSessionTranscriptUpdate({
      sessionFile: params.transcriptPath,
      // Deliberately NOT `params.sessionKey`: that one is the caller's raw key
      // for turn stamping and need not be canonical, and the live push's key
      // decides which subscribers see the entry. Only a key given for this
      // purpose is used, so the whole-file path keeps today's resolution
      // wherever one is not.
      ...(params.broadcastSessionKey ? { sessionKey: params.broadcastSessionKey } : {}),
      message: stampedMessageBody,
      messageId,
      ...(messageSeq === undefined ? {} : { messageSeq }),
    });
    return {
      ok: true,
      messageId,
      message: stampedMessageBody,
      ...(tailFallbackReason ? { tailFallbackReason } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      ...(tailFallbackReason ? { tailFallbackReason } : {}),
    };
  }
}
