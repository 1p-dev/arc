/**
 * A call's language, kept only when it looks like a language tag.
 *
 * No imports: the gateway's voice methods and the voice session registry both
 * use it, and tests that mock either module still get the real one.
 */

// A language subtag and any further subtags, as BCP 47 writes them ("en", "pt-BR", "zh-Hant-TW").
const LANGUAGE_TAG = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i;

/**
 * The call's language when the value looks like a language tag, else
 * undefined. The browser's Language setting is free text, and OpenAI Realtime
 * refuses a Fast voice call's whole session over a language it does not take
 * (a 24-character id reached mai's voice-bot on 2026-11-15), so anything else
 * is left out and the next source (the agent's voice config, then the voice
 * bot's default) decides.
 */
export function voiceLanguageTag(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed && LANGUAGE_TAG.test(trimmed) ? trimmed : undefined;
}
