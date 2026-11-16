/**
 * How long a caller may fall silent before a call takes their words as finished, in milliseconds. One value for
 * every call, chained or realtime, on every provider: the gateway sends it with the call (`turnEndSilenceMs` on the
 * voice session) and the voice-bot gives it to whatever hears the caller stop (its `voice_bot/turn_end.py` says
 * where). The operator found the cut-off a bit short on 2026-11-17: a realtime call on xAI, left at xAI's own
 * default, posted his words in pieces at short pauses mid-sentence.
 *
 * The voice-bot keeps the same default for a runtime that sends none; `turn-end.test.ts` pins the copy.
 */
export const DEFAULT_TURN_END_SILENCE_MS = 1000;
