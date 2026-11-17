/**
 * A Fast voice call's language switch, kept for the rest of the call.
 *
 * The voice bot runs `set_language` itself (`fast_voice_tools.py`): it gives the
 * call's realtime session new instructions and a new transcription language,
 * and only that session knows of it. A call the browser reconnects, or the
 * voice bot starts again, is prepared from the call's record, so it came back
 * in the language the browser or the agent's voice config gave. The voice bot
 * now reports the switch over the tunnel (`control.language`, `tunnel.ts`),
 * only on a call the record marks for it (`languageReport`), and the record
 * keeps it (`switchedLanguage`): every reconnect of the same call opens in it
 * (`buildRecord` in `sessions.ts`). It goes with the record when the call ends,
 * so a new call starts as before, and it is never written to the agent's voice
 * config or the operator's card: the switch is for this call.
 *
 * Only the live Fast voice call on its exact attempt, offered set_language, may
 * switch, as only such a call may run its tools (`fast-voice-tools.ts`), and
 * only to a language tag, as for any call's language (`language-tag.ts`).
 */

import { createSubsystemLogger } from "../logging/subsystem.js";
import { FAST_VOICE_SET_LANGUAGE } from "./fast-voice-tool-specs.js";
import { voiceLanguageTag } from "./language-tag.js";
import { remoteLiveVoiceOf } from "./remote-live-voice.js";
import { getVoiceSession, switchVoiceSessionLanguage } from "./sessions.js";

const log = createSubsystemLogger("voice");

/** The voice bot's report, as the tunnel received it: nothing in it is trusted yet. */
export type VoiceCallLanguageReport = {
  sessionKey?: unknown;
  callId?: unknown;
  instanceId?: unknown;
  language?: unknown;
};

export type VoiceCallLanguageResult =
  | { status: "kept"; language: string }
  | { status: "refused"; reason: "invalid_report" | "not_realtime_call"; detail: string };

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function refused(
  reason: "invalid_report" | "not_realtime_call",
  detail: string,
  callId: string | undefined,
): VoiceCallLanguageResult {
  log.warn(`evt=fast-voice-language-refused call=${callId ?? "none"} reason=${reason}`);
  return { status: "refused", reason, detail };
}

/** Keeps the language a live Fast voice call switched to, or says why not. */
export function keepVoiceCallLanguage(report: VoiceCallLanguageReport): VoiceCallLanguageResult {
  const sessionKey = text(report.sessionKey);
  const callId = text(report.callId);
  const instanceId = text(report.instanceId);
  // All three, always: a lookup missing one matches whichever attempt holds the chat now.
  if (!sessionKey || !callId || !instanceId) {
    return refused("invalid_report", "a language report names its chat, call and attempt", callId);
  }
  const live = getVoiceSession({ sessionKey, callId, instanceId });
  if (!live || live.callId !== callId || live.instanceId !== instanceId || !remoteLiveVoiceOf(live)) {
    return refused("not_realtime_call", "no live Fast voice call for this session", callId);
  }
  if (!live.realtimeTools?.some((tool) => tool.name === FAST_VOICE_SET_LANGUAGE)) {
    return refused("invalid_report", `this call was not offered ${FAST_VOICE_SET_LANGUAGE}`, callId);
  }
  const language = voiceLanguageTag(report.language);
  if (!language) {
    return refused("invalid_report", "the language is not a language tag", callId);
  }
  if (!switchVoiceSessionLanguage(live, language)) {
    return refused("not_realtime_call", "no live Fast voice call for this session", callId);
  }
  log.info(`evt=fast-voice-language-kept call=${callId} language=${language}`);
  return { status: "kept", language };
}
