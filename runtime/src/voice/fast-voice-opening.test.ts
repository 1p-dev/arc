/**
 * What a Fast voice call says while it connects, in the call's language (ARC, 2026-11-17, after a call in French
 * opened in English): the languages most calls are in have their own words, and any other opens in English.
 */
import { describe, expect, it } from "vitest";
import {
  FAST_VOICE_ASSISTANT_NAME,
  FAST_VOICE_OPENING_LANGUAGES,
  fastVoiceCues,
  fastVoiceOpening,
} from "./fast-voice-opening.js";

const ENGLISH_CUES = ["Hi, I'm Fast Chat. I can check things with Mai.", "I'm listening."];

describe("a Fast voice call's opening", () => {
  it("is Frank's English, unchanged, for a call in English or with no language", () => {
    expect(fastVoiceOpening("Mai")).toBe("Hi, I'm Fast Chat. I can check things with Mai.");
    expect(fastVoiceOpening("Mai", false)).toBe("Hi, I'm Fast Chat. I can take notes for Mai.");
    expect(fastVoiceCues("Mai", true)).toEqual(ENGLISH_CUES);
    expect(fastVoiceCues("Mai", true, "en")).toEqual(ENGLISH_CUES);
    expect(fastVoiceCues("Mai", true, "en-GB")).toEqual(ENGLISH_CUES);
    expect(fastVoiceCues("Mai", false, "en")).toEqual([
      "Hi, I'm Fast Chat. I can take notes for Mai.",
      "I'm listening.",
    ]);
  });

  it("is said in French on a call in French, a regional tag included", () => {
    const french = ["Bonjour, je suis Fast Chat. Je peux vérifier des choses avec Mai.", "Je vous écoute."];
    expect(fastVoiceCues("Mai", true, "fr")).toEqual(french);
    expect(fastVoiceCues("Mai", true, "fr-CA")).toEqual(french);
    expect(fastVoiceCues("Mai", true, " FR ")).toEqual(french);
    expect(fastVoiceOpening("Mai", false, "fr")).toBe(
      "Bonjour, je suis Fast Chat. Je peux prendre des notes pour Mai.",
    );
  });

  it("has words of its own for each of the common languages, with Fast Chat's name and the agent's", () => {
    expect(FAST_VOICE_OPENING_LANGUAGES.toSorted()).toEqual(["de", "en", "es", "fr", "it", "nl", "pt"]);
    for (const language of FAST_VOICE_OPENING_LANGUAGES) {
      const [checks, listening] = fastVoiceCues("Mai", true, language);
      const notes = fastVoiceOpening("Mai", false, language);
      for (const opening of [checks, notes]) {
        expect(opening, language).toContain(FAST_VOICE_ASSISTANT_NAME);
        expect(opening, language).toContain("Mai");
      }
      expect(checks, language).not.toBe(notes);
      if (language !== "en") {
        expect(checks, language).not.toBe(ENGLISH_CUES[0]);
        expect(listening, language).not.toBe(ENGLISH_CUES[1]);
      }
    }
    expect(fastVoiceCues("Mai", true, "de")).toEqual([
      "Hallo, ich bin Fast Chat. Ich kann Dinge mit Mai abklären.",
      "Ich höre zu.",
    ]);
    expect(fastVoiceCues("Mai", true, "pt-BR")).toEqual([
      "Olá, sou o Fast Chat. Posso verificar coisas com Mai.",
      "Pode falar.",
    ]);
  });

  it("falls back to English for any other language, and for a value that is not one", () => {
    // A name an object's prototype holds is not a language either.
    for (const language of ["ja", "pl", "xx", "", "  ", "constructor", "__proto__"]) {
      expect(fastVoiceCues("Mai", true, language), language).toEqual(ENGLISH_CUES);
    }
  });
});
