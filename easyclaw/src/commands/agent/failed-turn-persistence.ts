import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { flushSessionManagerWithoutAssistant } from "../../agents/pi-embedded-runner/session-manager-init.js";
import { guardSessionManager } from "../../agents/session-tool-result-guard-wrapper.js";
import { ensureSessionTranscriptHeader } from "../../config/sessions/transcript.js";
import type { AgentCommandOpts } from "./types.js";

export async function persistFailedUserTurn(params: {
  sessionFile: string;
  sessionId: string;
  sessionKey: string;
  sessionAgentId: string;
  easySessionVersion?: number;
  message: string;
  images?: AgentCommandOpts["images"];
  clientMessageId?: AgentCommandOpts["clientMessageId"];
  inputProvenance?: AgentCommandOpts["inputProvenance"];
  teamChat?: AgentCommandOpts["teamChat"];
  idempotencyKey: string;
}): Promise<{ messageId?: string; alreadyPersisted: boolean }> {
  const images = params.images ?? [];
  if (!params.message && images.length === 0) {
    throw new Error("failed turn has no user input to persist");
  }

  await ensureSessionTranscriptHeader({
    sessionFile: params.sessionFile,
    sessionId: params.sessionId,
    easySessionVersion: params.easySessionVersion,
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
}
