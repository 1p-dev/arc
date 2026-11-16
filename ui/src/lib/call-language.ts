/**
 * The language a voice call is spoken in, as the browser's voice settings keep it (`VoiceSettings.sttLanguage`, sent
 * with every call). It is chosen from a list, never typed: the Voice Harness's free-text Language box once stored a
 * 24-character id, and OpenAI Realtime refused that Fast voice call's whole session (2026-11-15). Empty is Automatic:
 * the call sends none, so the agent's own voice settings decide, then the voice bot, which speaks English.
 */

/** Automatic, stored as no language at all. */
export const AUTOMATIC_CALL_LANGUAGE = "";

/**
 * The languages a call can take: those OpenAI Realtime's input transcription lists, the narrowest of the call paths
 * (services/voice-bot `OPENAI_REALTIME_TRANSCRIPTION_LANGUAGES`, less `iw`, the old spelling of `he`). Each is a BCP 47
 * language subtag. A regional tag (`en-GB`) is left out: Fast voice keeps only its language, so the list offers
 * languages alone. The voice bot's list is Python, so `call-language.test.ts` pins this copy to it.
 */
export const CALL_LANGUAGES: readonly string[] = (
  "af ar az be bg bs ca cs cy da de el en es et fa fi fr gl he hi hr hu hy id is it ja kk kn ko lt lv mi mk mr ms " +
  "ne nl no pl pt ro ru sk sl sr sv sw ta th tl tr uk ur vi zh"
).split(" ");

// The gateway's rule for a call's language (runtime/src/voice/language-tag.ts, pinned by call-language.test.ts): a
// language subtag and any further subtags, as BCP 47 writes them.
const LANGUAGE_TAG = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i;

/** Whether the gateway keeps this as a call's language; anything else it drops, as if it were Automatic. */
export function isCallLanguageTag(value: unknown): value is string {
  return typeof value === "string" && LANGUAGE_TAG.test(value.trim());
}

/**
 * What a stored language shows as: a listed language by its listed spelling ("EN" is `en`), another tag the gateway
 * keeps as itself, and anything else (free text an older box saved) as Automatic, which is what the call does with it.
 * Nothing is rewritten: the stored value stays until a language is chosen.
 */
export function callLanguageChoice(stored: string | null | undefined): string {
  const given = (stored ?? "").trim();
  if (!isCallLanguageTag(given)) return AUTOMATIC_CALL_LANGUAGE;
  return CALL_LANGUAGES.find((tag) => tag.toLowerCase() === given.toLowerCase()) ?? given;
}

let names: Intl.DisplayNames | undefined;

/** A language's name in English (`de` is German), or its tag where this browser has no name for it. */
export function callLanguageName(tag: string): string {
  try {
    names ??= new Intl.DisplayNames(["en"], { type: "language", languageDisplay: "standard" });
    return names.of(tag) ?? tag;
  } catch {
    return tag;
  }
}

/** The picker's languages by name, with a stored tag the list lacks kept among them so it shows as itself. */
export function callLanguageOptions(current: string): Array<{ tag: string; name: string }> {
  const tags = current && !CALL_LANGUAGES.includes(current) ? [...CALL_LANGUAGES, current] : CALL_LANGUAGES;
  return tags.map((tag) => ({ tag, name: callLanguageName(tag) })).sort((a, b) => a.name.localeCompare(b.name, "en"));
}
