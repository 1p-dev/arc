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
 *
 * Every row carries a remote live voice record (`remote-live-voice.ts`): who
 * spoke, the provider and model that served the call, and when the line began
 * as the model reads times. The UI draws the voice model's rows as that
 * provider, and the model's copy heads each line with the speaker and time,
 * after a reload as much as live.
 */

import { resolveSessionAgentId } from "../agents/agent-scope.js";
import { formatAgentRequestTime } from "../agents/current-time.js";
import { operatorTimeZoneForTurn } from "../agents/prompt/operator-section.js";
import {
  appendAssistantTranscriptMessage,
  appendUserTranscriptMessage,
} from "../gateway/server-methods/chat-transcript-append.js";
import { loadSessionEntry } from "../gateway/session-utils.lookup.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { indexTranscriptMessage } from "../sessions/session-index-message.js";
import { type RemoteLiveVoiceRecord, remoteLiveVoiceOf } from "./remote-live-voice.js";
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
  /** When the line began (ms since the epoch): the caller starting to speak, or the reply starting. */
  at?: number;
};

/** The earliest a line may be dated before it arrives; anything older is the voice-bot's clock, not the call. */
const MAX_LINE_AGE_MS = 10 * 60_000;
/** How far ahead of the gateway the voice-bot's clock may run; such a time is read as now. */
const MAX_CLOCK_LEAD_MS = 5_000;

/** When the line began, if the voice-bot's time is plausible; else now. */
function lineTime(at: unknown, now: number): number {
  if (typeof at !== "number" || !Number.isFinite(at) || at > now + MAX_CLOCK_LEAD_MS || now - at > MAX_LINE_AGE_MS) {
    return now;
  }
  return Math.min(Math.floor(at), now);
}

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
  const remote = call ? remoteLiveVoiceOf(call) : undefined;
  if (!call || !remote) {
    return { status: "refused", reason: "not_realtime_call", detail: "no live fast-voice call for this session" };
  }

  const { cfg, storePath, entry, canonicalKey } = loadSessionEntry(call.sessionKey);
  const sessionId = entry?.sessionId;
  if (!sessionId || !storePath) {
    return { status: "refused", reason: "session_missing", detail: `no session entry for ${call.sessionKey}` };
  }
  const agentId = resolveSessionAgentId({ sessionKey: call.sessionKey, config: cfg });
  const idempotencyKey = `voice-realtime:${call.callId}:${call.instanceId}:${line.seq}`;
  const timestamp = lineTime(line.at, Date.now());
  const record: RemoteLiveVoiceRecord = {
    speaker: line.role === "user" ? "operator" : "voice-model",
    ...remote,
    callId: call.callId,
    spokenAt: formatAgentRequestTime(timestamp, operatorTimeZoneForTurn({ agentId, sessionKey: canonicalKey })),
  };
  const common = {
    sessionId,
    storePath,
    sessionFile: entry?.sessionFile,
    agentId,
    playerOneSessionVersion: entry?.playerOneSessionVersion,
    createIfMissing: true,
    idempotencyKey,
    remoteLiveVoice: record,
  };
  const appended =
    line.role === "user"
      ? appendUserTranscriptMessage({
          ...common,
          message: text,
          savedImages: [],
          sessionKey: canonicalKey,
          timestamp,
        })
      : appendAssistantTranscriptMessage({ ...common, message: text, broadcastSessionKey: canonicalKey, timestamp });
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
