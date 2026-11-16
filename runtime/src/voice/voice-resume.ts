/**
 * A live call that dropped while the agent was speaking, and has reconnected:
 * the turn that has the agent continue where the drop cut it off.
 *
 * The browser used to ask for it by sending "Please continue where you left
 * off." as a chat message, which the chat showed as the operator's although
 * they had said nothing (2026-11-16). The gateway now starts the turn itself,
 * as Fast voice's `ask_agent` does: its input is a typed `system-notice`
 * (`source: "voice"`, `event: "resume"`), which the chat does not draw and
 * which runs without tools. The operator sees the reconnect notice the browser
 * reports beside it, and nothing in their name.
 *
 * Only for the call that is live on the chat now, never on a Fast voice call
 * (its own voice model speaks there, not the agent) and never in a chat
 * another installation started.
 *
 * SPOKEN, WHEN THE VOICE-BOT CAN (Frank, 2026-11-16: "the agent should say the
 * rest out loud"). A voice-bot speaks only its own model stream, so a turn the
 * gateway starts is written in the chat and never heard. A voice-bot that
 * announces `VOICE_TUNNEL_CAPABILITY_VOICE_RESUME` asks for the continue
 * itself: one request to `/v1/chat/completions` with `VOICE_RESUME_HEADER`,
 * which the endpoint runs on the same typed entry (`resolveVoiceBotResume`)
 * instead of the request's messages, and streams back for the voice-bot to
 * speak. Such a call is marked when it starts (`voiceResume`, set by
 * voice.session.start and the tunnel's control.start), so the gateway and the
 * voice-bot agree on it: the browser's reconnect report then starts nothing
 * here (`voice_bot`), and the reply is given once.
 */

import type { getGatewaySubagentRuntime } from "../plugins/runtime/index.js";
import type { InputSystemEntry } from "../sessions/system-entry.js";
import { getVoiceSession } from "./sessions.js";

export const VOICE_RESUME_EVENT = "resume";

export const VOICE_RESUME_TEXT =
  "The live voice call dropped while you were speaking, and has reconnected. Continue naturally from where you left off. Keep it concise.";

/** The line a resume turn is given as its message; it is never prompted (the typed entry is the input). */
export const VOICE_RESUME_MESSAGE = "Continue the voice reply the dropped connection cut off, as its typed entry says.";

/** The headers the voice-bot sends on its own resume request (canon/wire-headers.ts). */
export { VOICE_RESUME_HEADER, VOICE_RESUME_HEARD_HEADER } from "../canon/wire-headers.js";
/** How much of what the caller heard the entry quotes: the end of it, where the reply was cut. */
const HEARD_MAX_CHARS = 600;

export type VoiceResumeOutcome = "started" | "no_call" | "fast_voice" | "hosted_chat" | "voice_bot";

export type VoiceResumeDeps = {
  subagent: Pick<ReturnType<typeof getGatewaySubagentRuntime>, "run">;
  getVoiceSession: typeof getVoiceSession;
  isHostedChat: (sessionKey: string) => Promise<boolean>;
};

async function isHostedChatDefault(sessionKey: string): Promise<boolean> {
  return (await import("../a2a/conversation/admission.js")).isA2aHostedChat(sessionKey);
}

async function defaultDeps(): Promise<VoiceResumeDeps> {
  // Loaded on first use, as for ask_agent: the plugin runtime is large.
  const { getGatewaySubagentRuntime } = await import("../plugins/runtime/index.js");
  return {
    subagent: getGatewaySubagentRuntime(),
    getVoiceSession,
    isHostedChat: isHostedChatDefault,
  };
}

/** The entry's words: the instruction, and the end of what the caller last heard when it is known. */
export function voiceResumeText(heard?: string): string {
  const said = heard?.trim();
  return said ? `${VOICE_RESUME_TEXT} The caller last heard you say: ${JSON.stringify(said)}` : VOICE_RESUME_TEXT;
}

/** The typed entry the resume turn runs on. One per call attempt: a repeat of the same reconnect is dropped. */
export function buildVoiceResumeEntry(call: { callId: string; instanceId: string }, attempt: number): InputSystemEntry {
  return {
    type: "system-notice",
    severity: "info",
    text: VOICE_RESUME_TEXT,
    data: { source: "voice", event: VOICE_RESUME_EVENT, callId: call.callId, instanceId: call.instanceId, attempt },
    idempotencyKey: `voice-resume:${call.callId}:${call.instanceId}:${attempt}`,
  };
}

/**
 * The voice-bot's own resume request (`VOICE_RESUME_HEADER` set): the typed
 * entry its turn runs on, for the call live on `sessionKey`, or `refused` when
 * there is no such call, it is a Fast voice call or the chat is another
 * installation's. A refused request must answer with no reply: run as an
 * ordinary turn it would replay the caller's last words as new ones. One entry
 * per request (`runId`). Undefined when the header is not set.
 */
export async function resolveVoiceBotResume(
  params: { header: string | undefined; heard: string | undefined; sessionKey: string; runId: string },
  deps: Pick<VoiceResumeDeps, "getVoiceSession" | "isHostedChat"> = {
    getVoiceSession,
    isHostedChat: isHostedChatDefault,
  },
): Promise<{ message: string; entry: InputSystemEntry } | "refused" | undefined> {
  if (params.header?.trim() !== "1") {
    return undefined;
  }
  const call = deps.getVoiceSession({ sessionKey: params.sessionKey });
  // Only a call started on a voice-bot that does this (`voiceResume`), which a Fast voice call never is.
  if (!call || !call.voiceResume || call.realtimeMode || (await deps.isHostedChat(call.sessionKey))) {
    return "refused";
  }
  let heard: string | undefined;
  try {
    heard = params.heard ? decodeURIComponent(params.heard).trim() : undefined;
  } catch {
    heard = undefined;
  }
  if (heard && heard.length > HEARD_MAX_CHARS) {
    heard = heard.slice(-HEARD_MAX_CHARS);
  }
  const idempotencyKey = `voice-resume:${call.callId}:${call.instanceId}:${params.runId}`;
  return {
    message: VOICE_RESUME_MESSAGE,
    entry: {
      type: "system-notice",
      severity: "info",
      text: voiceResumeText(heard),
      data: {
        source: "voice",
        event: VOICE_RESUME_EVENT,
        callId: call.callId,
        instanceId: call.instanceId,
        spoken: true,
      },
      idempotencyKey,
    },
  };
}

/**
 * Start the resume turn for the call live on `sessionKey`, when it is the call
 * named (`callId`, `instanceId`, either may be absent). Does not wait for the
 * turn: its reply lands in the chat like any other.
 */
export async function startVoiceResume(
  params: { sessionKey: string; callId?: string; instanceId?: string; attempt?: number },
  deps?: VoiceResumeDeps,
): Promise<VoiceResumeOutcome> {
  const d = deps ?? (await defaultDeps());
  const call = d.getVoiceSession({
    sessionKey: params.sessionKey,
    ...(params.callId ? { callId: params.callId } : {}),
    ...(params.instanceId ? { instanceId: params.instanceId } : {}),
  });
  if (!call) {
    return "no_call";
  }
  if (call.realtimeMode) {
    return "fast_voice";
  }
  if (await d.isHostedChat(call.sessionKey)) {
    return "hosted_chat";
  }
  // A call whose voice-bot asks for the continue itself speaks it; starting one here too would answer twice.
  if (call.voiceResume) {
    return "voice_bot";
  }
  const entry = buildVoiceResumeEntry(call, Math.max(1, Math.floor(params.attempt ?? 1)));
  await d.subagent.run({
    sessionKey: call.sessionKey,
    // The turn's input is the typed entry; this line is never prompted.
    message: VOICE_RESUME_MESSAGE,
    inputSystemEntry: entry,
    deliver: false,
    idempotencyKey: entry.idempotencyKey,
  });
  return "started";
}

/**
 * The voice turns on each chat while their request is open, with the tools
 * each has in flight: a voice-bot's resume stops the cut one so the rest is
 * spoken at once (Frank, 2026-11-16, via the Arc coordinator), but only while
 * it writes text. A turn with a tool running finishes as before, and the
 * resume waits behind it.
 *
 * THIS NARROWS THE 2026-11-13 RULE ("only a caller's interruption stops the run
 * behind a reply", docs/technical/subsystems/voice.md) for one case: a call
 * that reconnects mid-reply and asks for the rest. A hang-up with no reconnect,
 * an error and a closed tunnel still stop nothing.
 */
type LiveVoiceRun = { runId: string; abort: (reason: unknown) => void; toolsInFlight: Set<string> };
const liveVoiceRuns = new Map<string, LiveVoiceRun[]>();

/** Track a voice turn while its request is open; the returned handle notes its tools and releases it. */
export function trackLiveVoiceRun(params: { sessionKey: string; runId: string; abort: (reason: unknown) => void }): {
  toolStarted: (toolCallId: string) => void;
  toolEnded: (toolCallId: string) => void;
  release: () => void;
} {
  const run: LiveVoiceRun = { runId: params.runId, abort: params.abort, toolsInFlight: new Set() };
  liveVoiceRuns.set(params.sessionKey, [...(liveVoiceRuns.get(params.sessionKey) ?? []), run]);
  return {
    toolStarted: (toolCallId) => run.toolsInFlight.add(toolCallId),
    toolEnded: (toolCallId) => run.toolsInFlight.delete(toolCallId),
    release: () => {
      const left = (liveVoiceRuns.get(params.sessionKey) ?? []).filter((other) => other !== run);
      if (left.length > 0) {
        liveVoiceRuns.set(params.sessionKey, left);
      } else {
        liveVoiceRuns.delete(params.sessionKey);
      }
    },
  };
}

/**
 * Stop the turns a resume replaces on `sessionKey` (every tracked voice turn
 * but the resume's own), unless one has a tool in flight: then none is stopped
 * and the resume waits, as before. Says which happened.
 */
export function abortCutVoiceRuns(
  sessionKey: string,
  resumeRunId: string,
  reason: unknown,
): "aborted" | "tool_running" | "none" {
  const cut = (liveVoiceRuns.get(sessionKey) ?? []).filter((run) => run.runId !== resumeRunId);
  if (cut.length === 0) {
    return "none";
  }
  if (cut.some((run) => run.toolsInFlight.size > 0)) {
    return "tool_running";
  }
  for (const run of cut) {
    run.abort(reason);
  }
  return "aborted";
}

export const __testing = {
  reset: () => liveVoiceRuns.clear(),
};
