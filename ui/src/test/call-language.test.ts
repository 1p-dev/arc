// The call's language is chosen from a list of language tags, never typed (2026-11-15: the Voice Harness's free-text
// box stored a 24-character id, and OpenAI Realtime refused that Fast voice call's session over it). The list and the
// rule are copies, so they are pinned here to what they copy: every language offered is one the gateway keeps
// (runtime/src/voice/language-tag.ts) and one Fast voice's transcription takes (the voice bot's
// OPENAI_REALTIME_TRANSCRIPTION_LANGUAGES), and the UI's rule is the gateway's.

import { describe, expect, it } from "vitest";
import {
  AUTOMATIC_CALL_LANGUAGE,
  CALL_LANGUAGES,
  callLanguageChoice,
  callLanguageName,
  callLanguageOptions,
  isCallLanguageTag,
} from "@/lib/call-language";

type LanguageTagModule = { voiceLanguageTag: (value: unknown) => string | undefined };

// Loaded through import.meta.glob, as known-ui-routes.test.tsx loads the runtime's routing: Vite may read a file
// outside ui/ that way, and the UI's type-check does not follow it.
const GATEWAY = Object.values(
  import.meta.glob<LanguageTagModule>("../../../runtime/src/voice/language-tag.ts", { eager: true }),
);
const VOICE_BOT = Object.values(
  import.meta.glob<string>("../../../services/voice-bot/src/voice_bot/realtime_language.py", { eager: true, query: "?raw", import: "default" }),
);

/** The voice bot's list of the languages OpenAI Realtime's transcription takes. */
function realtimeLanguages(): Set<string> {
  const match = /OPENAI_REALTIME_TRANSCRIPTION_LANGUAGES\s*=\s*frozenset\(([\s\S]*?)\.split\(\)/.exec(VOICE_BOT[0] ?? "");
  expect(match, "OPENAI_REALTIME_TRANSCRIPTION_LANGUAGES has moved or changed shape: re-point this test").not.toBeNull();
  const words = [...match![1].matchAll(/"([^"]*)"/g)].map((part) => part[1]).join("");
  return new Set(words.split(/\s+/).filter(Boolean));
}

describe("the languages a call can be spoken in", () => {
  it("are each a language tag the gateway keeps, and one Fast voice's transcription takes", () => {
    expect(GATEWAY, "runtime/src/voice/language-tag.ts has moved: re-point this glob").toHaveLength(1);
    expect(VOICE_BOT, "services/voice-bot/src/voice_bot/realtime_language.py has moved: re-point this glob").toHaveLength(1);
    const realtime = realtimeLanguages();
    expect(CALL_LANGUAGES.length).toBeGreaterThan(40);
    expect(new Set(CALL_LANGUAGES).size).toBe(CALL_LANGUAGES.length);
    for (const tag of CALL_LANGUAGES) {
      expect(GATEWAY[0].voiceLanguageTag(tag), tag).toBe(tag);
      expect(isCallLanguageTag(tag), tag).toBe(true);
      expect(realtime.has(tag), `${tag} is not a language Fast voice takes`).toBe(true);
    }
    expect(CALL_LANGUAGES).toContain("en");
    expect(CALL_LANGUAGES).not.toContain("iw");
  });

  it("follow the gateway's rule for what a language tag is", () => {
    const { voiceLanguageTag } = GATEWAY[0];
    for (const value of ["en", "en-GB", "pt-BR", "zh-Hant-TW", "EN", "yue", " de ", "zqsudw0xdruwhfol0rvmrpmq", "english", "en_GB", "e", "", "12", "en-", 42, null]) {
      expect(isCallLanguageTag(value), String(value)).toBe(voiceLanguageTag(value) !== undefined);
    }
  });

  it("show a stored value as its language, a tag the list lacks as itself, and anything else as Automatic", () => {
    expect(callLanguageChoice("en")).toBe("en");
    expect(callLanguageChoice("EN")).toBe("en");
    expect(callLanguageChoice(" de ")).toBe("de");
    expect(callLanguageChoice("nl-BE")).toBe("nl-BE");
    expect(callLanguageChoice("zqsudw0xdruwhfol0rvmrpmq")).toBe(AUTOMATIC_CALL_LANGUAGE);
    expect(callLanguageChoice("English")).toBe(AUTOMATIC_CALL_LANGUAGE);
    expect(callLanguageChoice("")).toBe(AUTOMATIC_CALL_LANGUAGE);
    expect(callLanguageChoice(undefined)).toBe(AUTOMATIC_CALL_LANGUAGE);
  });

  it("are named in English and listed by name, with a stored tag the list lacks among them", () => {
    expect(callLanguageName("de")).toBe("German");
    const options = callLanguageOptions("en");
    expect(options).toHaveLength(CALL_LANGUAGES.length);
    expect(options.map((option) => option.name)).toEqual(options.map((option) => option.name).sort((a, b) => a.localeCompare(b, "en")));
    expect(callLanguageOptions("nl-BE").find((option) => option.tag === "nl-BE")?.name).toBe("Dutch (Belgium)");
  });
});
