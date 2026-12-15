/**
 * What the runtime holds for a Fast voice `ask_agent` request (`gateway/server-plugins.ts`,
 * `narrowPluginStatedProvenance`): when a non-plugin run carries a `voice-request` entry for a
 * live Fast voice call in this process's registry (`getVoiceSession`), its origin comes from that
 * live call's authenticated starter and transport (`voiceAskOrigin`), bounded by the target
 * session's immutable standing (`voiceCallSessionTurn`) rather than the chat's mutable `lastTurn`
 * (which a brand-new voice chat has not written yet).
 *
 * A loaded plugin never reaches this grant: `narrowPluginRun` already forces plugin-stated origins
 * outside, and any call running inside a loaded `pluginId` scope falls back to `report`. Phone
 * calls (`transport: "telephony"`), non-operator starters (`api`, `remote`, absent), ended or
 * mismatched calls, hosted chats, group/channel chats, contact DMs, sandboxed agents,
 * outside-origin sessions/jobs, unrecorded agent-created or externally-started sessions, and
 * unreadable stores all stay outside.
 */

import { voiceCallSessionTurn } from "../agents/turn-origin.js";
import type { MessageOrigin, TurnOrigin } from "../sessions/message-origin.js";
import { voiceAskOrigin } from "./call-turn-context.js";
import { remoteLiveVoiceOf } from "./remote-live-voice.js";
import { getVoiceSession, type VoiceSessionRecord } from "./sessions.js";

type VoiceRequestLocator = {
  callId: string;
  instanceId: string;
};

function readVoiceRequestLocator(inputSystemEntry: unknown): VoiceRequestLocator | undefined {
  if (!inputSystemEntry || typeof inputSystemEntry !== "object" || Array.isArray(inputSystemEntry)) {
    return undefined;
  }
  const entry = inputSystemEntry as { type?: unknown; data?: unknown };
  if (entry.type !== "voice-request") {
    return undefined;
  }
  const data = entry.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return undefined;
  }
  const rawCallId = (data as { callId?: unknown }).callId;
  const rawInstanceId = (data as { instanceId?: unknown }).instanceId;
  const callId = typeof rawCallId === "string" ? rawCallId.trim() : "";
  const instanceId = typeof rawInstanceId === "string" ? rawInstanceId.trim() : "";
  if (!callId || !instanceId) {
    return undefined;
  }
  return { callId, instanceId };
}

export type VoiceRequestHeldTurnDeps = {
  getVoiceSession: typeof getVoiceSession;
  sessionTurn: (sessionKey: string, callOrigin: MessageOrigin) => TurnOrigin;
};

const DEFAULT_DEPS: VoiceRequestHeldTurnDeps = {
  getVoiceSession,
  sessionTurn: voiceCallSessionTurn,
};

/**
 * Resolves the runtime-held turn for a `voice-request` subagent run, or returns `report`
 * unchanged for every other run (non-voice entries, loaded plugins, unreadable reports, or no
 * matching live Fast voice call).
 */
export function voiceRequestHeldTurn(
  report: TurnOrigin,
  params: {
    sessionKey: string;
    inputSystemEntry?: unknown;
    pluginId?: string;
  },
  deps: VoiceRequestHeldTurnDeps = DEFAULT_DEPS,
): TurnOrigin {
  if (params.pluginId || report.unreadable === true) {
    return report;
  }
  const locator = readVoiceRequestLocator(params.inputSystemEntry);
  if (!locator) {
    return report;
  }
  const sessionKey = params.sessionKey.trim();
  if (!sessionKey) {
    return report;
  }
  const live: VoiceSessionRecord | undefined = deps.getVoiceSession({
    sessionKey,
    callId: locator.callId,
    instanceId: locator.instanceId,
  });
  if (
    !live ||
    live.sessionKey !== sessionKey ||
    live.callId !== locator.callId ||
    live.instanceId !== locator.instanceId ||
    !remoteLiveVoiceOf(live)
  ) {
    return report;
  }
  return deps.sessionTurn(sessionKey, voiceAskOrigin(live));
}
