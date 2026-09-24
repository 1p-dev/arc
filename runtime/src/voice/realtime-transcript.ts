/**
 * The transcript of a fast-voice call, written into its chat.
 *
 * On the ordinary path each turn reaches the agent as a chat request, so the
 * run writes both sides. A fast-voice call never asks the agent: OpenAI
 * Realtime hears and answers, so the voice-bot hands each finished line to
 * the gateway over the tunnel and it is appended here, the caller's words as
 * a user row and the reply as an assistant row, in the order they finished.
 *
 * Only a live fast-voice call on this exact attempt may write, so a stale or
 * forged line from the tunnel cannot land in a chat. Each line carries the
 * voice-bot's sequence number, which makes a retry append once.
 */

import { resolveSessionAgentId } from "../agents/agent-scope.js";
import {
  appendAssistantTranscriptMessage,
  appendUserTranscriptMessage,
} from "../gateway/server-methods/chat-transcript-append.js";
import { loadSessionEntry } from "../gateway/session-utils.lookup.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { indexTranscriptMessage } from "../sessions/session-index-message.js";
import { getVoiceSession } from "./sessions.js";

const log = createSubsystemLogger("voice");

export type RealtimeTranscriptLine = {
  sessionKey: string;
  callId?: string;
  instanceId?: string;
  role: "user" | "assistant";
  text: string;
  /** The voice-bot's per-call order number for this line. */
  seq: number;
};

export type RealtimeTranscriptResult =
  | { status: "appended"; messageId?: string }
  | { status: "duplicate" }
  | {
      status: "refused";
      reason: "not_realtime_call" | "invalid_line" | "session_missing" | "write_failed";
      detail: string;
    };

export function appendRealtimeVoiceTranscript(line: RealtimeTranscriptLine): RealtimeTranscriptResult {
  const text = typeof line.text === "string" ? line.text.trim() : "";
  if (!text || (line.role !== "user" && line.role !== "assistant") || !Number.isInteger(line.seq) || line.seq < 0) {
    return {
      status: "refused",
      reason: "invalid_line",
      detail: "a line needs a role, text and a whole sequence number",
    };
  }
  const call = getVoiceSession({ sessionKey: line.sessionKey, callId: line.callId, instanceId: line.instanceId });
  if (!call?.realtimeMode) {
    return { status: "refused", reason: "not_realtime_call", detail: "no live fast-voice call for this session" };
  }

  const { cfg, storePath, entry, canonicalKey } = loadSessionEntry(call.sessionKey);
  const sessionId = entry?.sessionId;
  if (!sessionId || !storePath) {
    return { status: "refused", reason: "session_missing", detail: `no session entry for ${call.sessionKey}` };
  }
  const agentId = resolveSessionAgentId({ sessionKey: call.sessionKey, config: cfg });
  const idempotencyKey = `voice-realtime:${call.callId}:${call.instanceId}:${line.seq}`;
  const common = {
    sessionId,
    storePath,
    sessionFile: entry?.sessionFile,
    agentId,
    easySessionVersion: entry?.easySessionVersion,
    createIfMissing: true,
    idempotencyKey,
  };
  const appended =
    line.role === "user"
      ? appendUserTranscriptMessage({
          ...common,
          message: text,
          savedImages: [],
          sessionKey: canonicalKey,
          timestamp: Date.now(),
        })
      : appendAssistantTranscriptMessage({ ...common, message: text, broadcastSessionKey: canonicalKey });
  if (!appended.ok) {
    return { status: "refused", reason: "write_failed", detail: appended.error ?? "unknown error" };
  }
  if (!appended.messageId) {
    return { status: "duplicate" };
  }
  if (appended.message) {
    // Counted in the chat catalogue as a run's own rows are.
    indexTranscriptMessage({
      sessionKey: canonicalKey,
      agentId,
      message: appended.message,
      logger: log,
      source: "fast voice transcript",
    });
  }
  return { status: "appended", messageId: appended.messageId };
}
