import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { flushSessionManagerWithoutAssistant } from "../../agents/pi-embedded-runner/session-manager-init.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { emitSessionTranscriptUpdate } from "../../sessions/transcript-events.js";
import { getSessionTranscriptSeqForEntry, installSessionTranscriptSeqTracker } from "../../sessions/transcript-seq.js";
import { appendTranscriptEntryByTail, type TailAppendFallbackReason } from "../../sessions/transcript-tail-append.js";
import { stampExternalUserMessageTurn } from "../../sessions/turn-stamping.js";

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
  /** Typed system-entry metadata stored under `openclawSystem` (see sessions/system-entry.ts). */
  system?: Record<string, unknown>;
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
    provider: "openclaw",
    model: "gateway-injected",
    ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
    ...(params.abortMeta
      ? {
          openclawAbort: {
            aborted: true,
            origin: params.abortMeta.origin,
            runId: params.abortMeta.runId,
          },
        }
      : {}),
    ...(params.system ? { openclawSystem: params.system } : {}),
  };
}

export function appendInjectedAssistantMessageToTranscript(params: {
  transcriptPath: string;
  message: string;
  label?: string;
  idempotencyKey?: string;
  abortMeta?: GatewayInjectedAbortMeta;
  /** Typed system-entry metadata stored under `openclawSystem` (see sessions/system-entry.ts). */
  system?: Record<string, unknown>;
  now?: number;
}): GatewayInjectedTranscriptAppendResult {
  const messageBody = buildGatewayInjectedAssistantMessage(params);

  try {
    // IMPORTANT: Use SessionManager so the entry is attached to the current leaf via parentId.
    // Raw jsonl appends break the parent chain and can hide compaction summaries from context.
    // turn-path: whole-read KNOWN inject-assistant -- this writer has no tail
    // path at all, so every injected assistant entry pays pi's whole-file
    // synchronous open. `appendTranscriptEntryByTail` (incident 2's fix) is the
    // replacement, and the leaf it needs is the same one the tail scan finds.
    const sessionManager = SessionManager.open(params.transcriptPath);
    installSessionTranscriptSeqTracker(sessionManager);
    const messageId = sessionManager.appendMessage(messageBody);
    const messageSeq = getSessionTranscriptSeqForEntry(sessionManager, messageId);
    emitSessionTranscriptUpdate({
      sessionFile: params.transcriptPath,
      message: messageBody,
      messageId,
      ...(messageSeq === undefined ? {} : { messageSeq }),
    });
    return { ok: true, messageId, message: messageBody };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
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
  /** Typed system-entry metadata stored under `openclawSystem` (see sessions/system-entry.ts). */
  system?: Record<string, unknown>;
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
   * Allow the bounded tail writer (`sessions/transcript-tail-append.ts`) to
   * place this entry without opening a SessionManager over the whole file.
   *
   * Opt-in, because it is only equivalent for a message that needs nothing from
   * the rest of the transcript. A turn-stamped external user message does need
   * it (`stampExternalUserMessageTurn` walks the leaf branch), which is why the
   * fast path also refuses whenever a `sessionKey` is present. System entries --
   * the callers that pay this cost on a timer -- carry neither.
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
    ...(params.system ? { openclawSystem: params.system } : {}),
  };

  let tailFallbackReason: TailAppendFallbackReason | undefined;
  if (params.tailAppend && !params.sessionKey) {
    try {
      const appended = appendTranscriptEntryByTail({
        transcriptPath: params.transcriptPath,
        message: messageBody,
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
          message: messageBody,
          messageId: appended.entryId,
          ...(appended.messageSeq === undefined ? {} : { messageSeq: appended.messageSeq }),
        });
        return { ok: true, messageId: appended.entryId, message: messageBody };
      }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  try {
    // turn-path: whole-read KNOWN inject-user -- the tail-append fast path above
    // is gated on `!params.sessionKey`, because `stampExternalUserMessageTurn`
    // wants a SessionManager. So an inject that names its session -- which is
    // now every keyed caller, after the fix that made writers name their session
    // (5724c1779) -- always pays the whole-file open. The stamp is the thing to
    // move, not the open.
    const sessionManager = SessionManager.open(params.transcriptPath);
    installSessionTranscriptSeqTracker(sessionManager);
    const stampedMessageBody = stampExternalUserMessageTurn({
      sessionManager,
      sessionKey: params.sessionKey,
      message: messageBody,
    }) as AppendMessageArg & Record<string, unknown>;
    const messageId = sessionManager.appendMessage(stampedMessageBody);
    flushSessionManagerWithoutAssistant(sessionManager);
    const messageSeq = getSessionTranscriptSeqForEntry(sessionManager, messageId);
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
