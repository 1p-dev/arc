/**
 * The one spoken-language rule: strict on what it accepts, helpful on what it
 * refuses. Every write path to the operator card's `language` goes through
 * `checkSpeechLanguage`, and the voice-note transcriber is handed only what it
 * accepted, so these cases are the contract.
 */
import { describe, expect, it } from "vitest";
import {
  checkSpeechLanguage,
  INVALID_LANGUAGE_CODE,
  SPEECH_LANGUAGE_CODES,
  SPEECH_LANGUAGE_EXPECTED,
  speechLanguageName,
} from "./speech-language.js";

describe("checkSpeechLanguage accepts an ISO 639-1 code the transcriber takes, as written", () => {
  it.each(["en", "mt", "de", "es", "zh", "he", "no", "nn", "tl", "lb"])("%s", (code) => {
    expect(checkSpeechLanguage(code)).toEqual({ ok: true, language: code });
  });

  it("is exactly the two-letter codes of the transcriber's own list", () => {
    // Whisper (Groq's whisper-large-v3-turbo) takes 100 codes; three are not
    // ISO 639-1 (`haw`, `yue`, and `jw`, its own spelling of Javanese) and are
    // left out, so every accepted code is both.
    expect(SPEECH_LANGUAGE_CODES).toHaveLength(97);
    for (const code of SPEECH_LANGUAGE_CODES) {
      expect(code).toMatch(/^[a-z]{2}$/);
    }
    expect(new Set(SPEECH_LANGUAGE_CODES).size).toBe(SPEECH_LANGUAGE_CODES.length);
  });

  it("names a code in English", () => {
    expect(speechLanguageName("mt")).toBe("Maltese");
    expect(speechLanguageName("en")).toBe("English");
  });
});

describe("checkSpeechLanguage refuses everything else, naming the form and the nearest codes", () => {
  it.each([
    ["English", "a name", "en"],
    ["english", "a name", "en"],
    ["Maltese", "a name", "mt"],
    ["Malti", "the language's own name", "mt"],
    ["Español", "the language's own name", "es"],
    ["EN", "the wrong case", "en"],
    ["en-GB", "a regional tag", "en"],
    ["en_US", "a regional tag", "en"],
    ["pt-BR", "a regional tag", "pt"],
    ["zh-Hans", "a script tag", "zh"],
    ["eng", "a three-letter code", "en"],
    ["mlt", "a three-letter code", "mt"],
    ["iw", "a retired code", "he"],
    ["nb", "a code the transcriber does not take", "no"],
    ["en ", "a trailing space", "en"],
    ["Englsh", "a misspelling", "en"],
  ])("%s (%s)", (value, _why, first) => {
    const check = checkSpeechLanguage(value);
    expect(check.ok).toBe(false);
    if (check.ok) {
      return;
    }
    expect(check.code).toBe(INVALID_LANGUAGE_CODE);
    expect(check.expected).toBe(SPEECH_LANGUAGE_EXPECTED);
    expect(check.message).toContain(SPEECH_LANGUAGE_EXPECTED);
    expect(check.suggestions[0]).toBe(first);
    // Every suggestion is itself accepted: a model that takes one succeeds.
    for (const code of check.suggestions) {
      expect(checkSpeechLanguage(code).ok).toBe(true);
    }
    expect(check.suggestions.length).toBeLessThanOrEqual(5);
  });

  it.each([
    ["haw", "not ISO 639-1"],
    ["jw", "the transcriber's own spelling, not ISO 639-1"],
    ["xx", "no such language"],
    ["auto", "not a language"],
    ["", "empty"],
  ])("%s (%s) is refused", (value) => {
    const check = checkSpeechLanguage(value);
    expect(check).toMatchObject({ ok: false, code: INVALID_LANGUAGE_CODE, expected: SPEECH_LANGUAGE_EXPECTED });
  });

  it("refuses a value that is not a string at all", () => {
    for (const value of [undefined, null, 2, { language: "en" }, ["en"]]) {
      expect(checkSpeechLanguage(value)).toMatchObject({ ok: false, code: INVALID_LANGUAGE_CODE });
    }
  });

  it("says to ask the operator when nothing is near", () => {
    const check = checkSpeechLanguage("qqqqqq");
    expect(check).toMatchObject({ ok: false, suggestions: [] });
    expect(!check.ok && check.message).toContain("Ask the operator");
  });
});
