import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { flushSessionManagerWithoutAssistant } from "../../agents/pi-embedded-runner/session-manager-init.js";
import {
  isDrainRefusalHeldByQueue,
  isRetryableSessionInputHeldByQueue,
} from "../../agents/session-input/drain-hold.js";
import { guardSessionManager } from "../../agents/session-tool-result-guard-wrapper.js";
import { acquireSessionWriteLock } from "../../agents/session-write-lock.js";
import { ensureSessionTranscriptHeader } from "../../config/sessions/transcript.js";
import { refuseTranscriptLink } from "../../sessions/transcript-file.js";
import type { AgentCommandOpts } from "./types.js";

export async function persistFailedUserTurn(params: {
  sessionFile: string;
  sessionId: string;
  sessionKey: string;
  sessionAgentId: string;
  playerOneSessionVersion?: number;
  message: string;
  images?: AgentCommandOpts["images"];
  clientMessageId?: AgentCommandOpts["clientMessageId"];
  /** A card press, persisted beside the client message id (private-repo/1p/plans/ui-cards/). */
  uiResponse?: AgentCommandOpts["uiResponse"];
  inputProvenance?: AgentCommandOpts["inputProvenance"];
  teamChat?: AgentCommandOpts["teamChat"];
  idempotencyKey: string;
  /** Re-prove the generation after the transcript lock and before any write. */
  beforeTranscriptWrite?: () => void | Promise<void>;
  /**
   * What ended the turn, from a caller whose turn had not started when it
   * failed. A refusal at admission by a draining gateway leaves an input the
   * session-input queue holds to the next process (`drain-hold.ts`). A caller
   * past lifecycle start never passes it: that turn may have run tools, and its
   * input is written whatever ended it.
   */
  failure?: unknown;
  /** True when dispatched from the durable `session-input` queue. */
  sessionInputDispatch?: boolean;
  /** True when the turn was stopped on purpose rather than failing transiently. */
  stopped?: boolean;
  /** True when the turn had already started a tool call, visible answer, or unobservable external run. */
  workStarted?: boolean;
}): Promise<{ messageId?: string; alreadyPersisted: boolean; heldByQueue?: true }> {
  const images = params.images ?? [];
  if (!params.message && images.length === 0) {
    throw new Error("failed turn has no user input to persist");
  }
  // Refused at admission by a drain, or failed before anything started while
  // the session-input queue still holds it for retry: leave it out of the
  // transcript so the retry runs it and writes it once.
  if (
    isDrainRefusalHeldByQueue({
      failure: params.failure,
      sessionKey: params.sessionKey,
      clientMessageId: params.clientMessageId,
    }) ||
    isRetryableSessionInputHeldByQueue({
      sessionInputDispatch: params.sessionInputDispatch,
      stopped: params.stopped,
      workStarted: params.workStarted,
      sessionKey: params.sessionKey,
      clientMessageId: params.clientMessageId,
    })
  ) {
    return { alreadyPersisted: false, heldByQueue: true };
  }

  const sessionLock = await acquireSessionWriteLock({ sessionFile: params.sessionFile });
  try {
    // Lock order is transcript -> SessionStore -> catalogue. Passthrough
    // callers provide the latter two checks through this callback.
    await params.beforeTranscriptWrite?.();
    await ensureSessionTranscriptHeader({
      sessionFile: params.sessionFile,
      sessionId: params.sessionId,
      playerOneSessionVersion: params.playerOneSessionVersion,
    });

    refuseTranscriptLink(params.sessionFile);
    const rawSessionManager = SessionManager.open(params.sessionFile);
    const existing = rawSessionManager
      .getEntries()
      .find(
        (entry) =>
          entry.type === "message" &&
          (entry.message as { idempotencyKey?: unknown }).idempotencyKey === params.idempotencyKey,
      );
    if (existing?.type === "message") {
      return { messageId: existing.id, alreadyPersisted: true };
    }

    const sessionManager = guardSessionManager(rawSessionManager, {
      agentId: params.sessionAgentId,
      sessionKey: params.sessionKey,
      clientMessageId: params.clientMessageId,
      uiResponse: params.uiResponse,
      inputProvenance: params.inputProvenance,
      teamChat: params.teamChat,
    });
    const content =
      images.length > 0
        ? [...(params.message ? [{ type: "text" as const, text: params.message }] : []), ...images]
        : params.message;
    const messageId = sessionManager.appendMessage({
      role: "user",
      content,
      timestamp: Date.now(),
      idempotencyKey: params.idempotencyKey,
    } as Parameters<SessionManager["appendMessage"]>[0]);
    if (typeof messageId !== "string" || !messageId) {
      throw new Error("failed user turn was not appended to the transcript");
    }
    flushSessionManagerWithoutAssistant(sessionManager);
    return { messageId, alreadyPersisted: false };
  } finally {
    await sessionLock.release();
  }
}
