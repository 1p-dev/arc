import type { MessageOrigin } from "../sessions/message-origin.js";

/**
 * The transport a phone call registers its voice session under.
 *
 * Kept in this zero-import leaf module alongside the live-session registry
 * symbol so origin checks (`agents/turn-origin.ts`,
 * `gateway/voice-call-owner-authority.ts`) can read both without importing
 * `voice/telephony/entries.ts` or `voice/sessions.ts`.
 */
export const TELEPHONY_TRANSPORT = "telephony";

/** Process-global voice session registry key (`voice/sessions.ts`). */
export const VOICE_SESSION_STATE_SYMBOL = Symbol.for("player-one.voice.session-state");

export type LiveVoiceSessionOrigin = {
  transport: string;
  startedByOrigin?: MessageOrigin;
};

type VoiceSessionStateLike = {
  sessionsBySessionKey?: Map<string, LiveVoiceSessionOrigin>;
};

/**
 * Read-only lookup against the live voice session registry (`voice/sessions.ts`)
 * without importing gateway or transcript modules into `agents/turn-origin.ts`.
 */
export function readLiveVoiceSessionOrigin(sessionKey: string): LiveVoiceSessionOrigin | undefined {
  const key = sessionKey.trim();
  if (!key) {
    return undefined;
  }
  const state = (globalThis as Record<PropertyKey, unknown>)[VOICE_SESSION_STATE_SYMBOL] as
    | VoiceSessionStateLike
    | undefined;
  const live = state?.sessionsBySessionKey?.get(key);
  if (!live) {
    return undefined;
  }
  return {
    transport: live.transport,
    ...(live.startedByOrigin !== undefined ? { startedByOrigin: live.startedByOrigin } : {}),
  };
}

/** True when a live voice session is a telephone call rather than a browser or app call. */
export function isLiveTelephonyVoiceSession(session: LiveVoiceSessionOrigin): boolean {
  return session.transport === TELEPHONY_TRANSPORT || session.startedByOrigin === "phone";
}
