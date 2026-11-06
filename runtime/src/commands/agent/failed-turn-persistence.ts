import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { flushSessionManagerWithoutAssistant } from "../../agents/pi-embedded-runner/session-manager-init.js";
import { guardSessionManager } from "../../agents/session-tool-result-guard-wrapper.js";
import { acquireSessionWriteLock } from "../../agents/session-write-lock.js";
import { ensureSessionTranscriptHeader } from "../../config/sessions/transcript.js";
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
}): Promise<{ messageId?: string; alreadyPersisted: boolean }> {
  const images = params.images ?? [];
  if (!params.message && images.length === 0) {
    throw new Error("failed turn has no user input to persist");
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
