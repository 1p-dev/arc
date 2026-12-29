/**
 * The transcript of a fast-voice call, written into its chat.
 *
 * On the ordinary path each turn reaches the agent as a chat request, so the
 * run writes both sides. On a fast-voice call a speech-to-speech model hears
 * and answers, not the agent, so the voice-bot hands each finished line to
 * the gateway over the tunnel and it is appended here, the caller's words as
 * a user row and the voice model's reply as an assistant row, in the order
 * they finished. The agent writes only its own turns, for `ask_agent`.
 *
 * Only a live fast-voice call on this exact attempt may write, so a stale or
 * forged line from the tunnel cannot land in a chat. Each line carries the
 * voice-bot's sequence number, which makes a retry append once.
 *
 * A line is written in the chat's session lane, behind any turn running
 * there: the agent's turn for the call's `ask_agent` (`fast-voice-ask-agent.ts`)
 * holds the chat's transcript open for as long as it runs, and a row appended
 * beside it would start a branch the chat's history no longer follows. So the
 * tunnel queues a line (`queueRealtimeVoiceTranscript`) and answers at once,
 * and the lines spoken while the agent works land after its turn, in order.
 *
 * Every row carries a remote live voice record (`remote-live-voice.ts`): who
 * spoke, the provider and model that served the call, and when the line began
 * as the model reads times. The UI draws the voice model's rows as that
 * provider, and the model's copy heads each line with the speaker and time,
 * after a reload as much as live.
 */

import { resolveSessionAgentId } from "../agents/agent-scope.js";
import { formatAgentRequestTime } from "../agents/current-time.js";
import { resolveSessionLane } from "../agents/pi-embedded-runner/lanes.js";
import { operatorTimeZoneForTurn } from "../agents/prompt/operator-section.js";
import {
  appendAssistantTranscriptMessage,
  appendUserTranscriptMessage,
} from "../gateway/server-methods/chat-transcript-append.js";
import { loadSessionEntry } from "../gateway/session-utils.lookup.js";
import { notePersonActivity } from "../infra/person-activity.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { enqueueCommandInLane } from "../process/command-queue.js";
import { indexTranscriptMessage } from "../sessions/session-index-message.js";
import { recordOperatorParticipation, shouldRecordFastVoiceParticipation } from "../sidebar/operator-participation.js";
import { type RemoteLiveVoiceRecord, remoteLiveVoiceOf } from "./remote-live-voice.js";
import { getVoiceSession, type VoiceSessionRecord } from "./sessions.js";

type RemoteLiveVoice = NonNullable<ReturnType<typeof remoteLiveVoiceOf>>;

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

type AcceptedLine = { call: VoiceSessionRecord; remote: RemoteLiveVoice; line: RealtimeTranscriptLine; text: string };

/** The line and the live call it belongs to, or why it may not be written. */
function acceptLine(
  line: RealtimeTranscriptLine,
): AcceptedLine | Extract<RealtimeTranscriptResult, { status: "refused" }> {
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
  return { call, remote, line, text };
}

/** Writes one line now. Only from inside the chat's session lane, or where no turn can be running. */
export function appendRealtimeVoiceTranscript(line: RealtimeTranscriptLine): RealtimeTranscriptResult {
  const accepted = acceptLine(line);
  return "status" in accepted ? accepted : writeLine(accepted);
}

/** The longest a line waits for the turn ahead of it before the queue says so in the log. */
const LANE_WAIT_WARN_MS = 5 * 60_000;

/**
 * Checks a line against the live call now, and writes it in the chat's
 * session lane, behind any turn running there. A line refused now is refused
 * to the voice bot. With the lane free the line is written at once and the
 * write's own result is the answer, a failure included. Behind a turn it is
 * answered `queued`, written with the call it was accepted for even if the
 * call has ended by then, and a failed write is logged; a restart before it
 * runs loses it, as it would lose the voice bot's retry.
 */
export function queueRealtimeVoiceTranscript(
  line: RealtimeTranscriptLine,
): RealtimeTranscriptResult | { status: "queued" } {
  const accepted = acceptLine(line);
  if ("status" in accepted) {
    return accepted;
  }
  let written: RealtimeTranscriptResult | undefined;
  enqueueCommandInLane(
    resolveSessionLane(accepted.call.sessionKey),
    async () => {
      written = writeLine(accepted);
      return written;
    },
    // A line spoken as the runtime shuts down still goes behind the turn it is draining.
    { warnAfterMs: LANE_WAIT_WARN_MS, allowWhileDraining: true },
  )
    .then((result) => {
      if (result.status === "refused") {
        log.warn(
          `evt=fast_voice_transcript_refused call=${accepted.call.callId} seq=${line.seq} reason=${result.reason}`,
        );
      }
    })
    .catch((error: unknown) => {
      log.warn(
        `evt=fast_voice_transcript_refused call=${accepted.call.callId} seq=${line.seq} reason=${JSON.stringify(error instanceof Error ? error.message : String(error))}`,
      );
    });
  // A free lane runs the task before `enqueueCommandInLane` returns, so the write has already happened.
  return written ?? { status: "queued" };
}

function writeLine({ call, remote, line, text }: AcceptedLine): RealtimeTranscriptResult {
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
  if (
    shouldRecordFastVoiceParticipation({
      role: line.role,
      transport: call.transport,
      startedByOrigin: call.startedByOrigin,
    })
  ) {
    // The operator's words on a live Fast voice call they started, written once: a person using the install.
    notePersonActivity(timestamp);
    void recordOperatorParticipation({
      sessionKey: canonicalKey,
      agentId,
      operatorId: call.startedByOperatorId,
      activityAtMs: timestamp,
    }).catch((error: unknown) => {
      log.warn(
        `fast voice operator participation index failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }
  return { status: "appended", messageId: appended.messageId };
}
