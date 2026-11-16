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
 */

import type { getGatewaySubagentRuntime } from "../plugins/runtime/index.js";
import type { InputSystemEntry } from "../sessions/system-entry.js";
import { getVoiceSession } from "./sessions.js";

export const VOICE_RESUME_EVENT = "resume";

export const VOICE_RESUME_TEXT =
  "The live voice call dropped while you were speaking, and has reconnected. Continue naturally from where you left off. Keep it concise.";

export type VoiceResumeOutcome = "started" | "no_call" | "fast_voice" | "hosted_chat";

export type VoiceResumeDeps = {
  subagent: Pick<ReturnType<typeof getGatewaySubagentRuntime>, "run">;
  getVoiceSession: typeof getVoiceSession;
  isHostedChat: (sessionKey: string) => Promise<boolean>;
};

async function defaultDeps(): Promise<VoiceResumeDeps> {
  // Loaded on first use, as for ask_agent: the plugin runtime is large.
  const { getGatewaySubagentRuntime } = await import("../plugins/runtime/index.js");
  return {
    subagent: getGatewaySubagentRuntime(),
    getVoiceSession,
    isHostedChat: async (sessionKey) => (await import("../a2a/conversation/admission.js")).isA2aHostedChat(sessionKey),
  };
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
  const entry = buildVoiceResumeEntry(call, Math.max(1, Math.floor(params.attempt ?? 1)));
  await d.subagent.run({
    sessionKey: call.sessionKey,
    // The turn's input is the typed entry; this line is never prompted.
    message: "Continue the voice reply the dropped connection cut off, as its typed entry says.",
    inputSystemEntry: entry,
    deliver: false,
    idempotencyKey: entry.idempotencyKey,
  });
  return "started";
}
