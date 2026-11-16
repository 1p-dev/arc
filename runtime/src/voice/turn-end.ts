import type { PlayerOneConfig } from "../config/config.js";

/**
 * How long a caller may fall silent before a call takes their words as finished, in milliseconds. One value for
 * every call, chained or realtime, on every provider: the gateway sends it with the call (`turnEndSilenceMs` on the
 * voice session) and the voice-bot gives it to whatever hears the caller stop (its `voice_bot/turn_end.py` says
 * where). The operator found the cut-off a bit short on 2026-11-17: a realtime call on xAI, left at xAI's own
 * default, posted his words in pieces at short pauses mid-sentence.
 *
 * The installation chooses one of three pauses (`agents.defaults.callTurnPause`, Chat settings > Voice > All agents);
 * unset is `normal`. The voice-bot keeps the default for a runtime that sends none; `turn-end.test.ts` pins the copy.
 */
export const CALL_TURN_PAUSES = { short: 500, normal: 1000, long: 2000 } as const;

export type CallTurnPause = keyof typeof CALL_TURN_PAUSES;

export const DEFAULT_CALL_TURN_PAUSE: CallTurnPause = "normal";

export const DEFAULT_TURN_END_SILENCE_MS: number = CALL_TURN_PAUSES[DEFAULT_CALL_TURN_PAUSE];

/** The installation's pause in milliseconds: its `callTurnPause`, else the default. */
export function callTurnEndSilenceMs(cfg: PlayerOneConfig): number {
  const pause = cfg.agents?.defaults?.callTurnPause;
  return pause && Object.hasOwn(CALL_TURN_PAUSES, pause) ? CALL_TURN_PAUSES[pause] : DEFAULT_TURN_END_SILENCE_MS;
}
