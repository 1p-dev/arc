/**
 * What a call says while it connects, chained and Fast voice alike (ARC, 2026-11-17): a new call says its cues in its
 * language, and a reconnect of the live call says none.
 */
import { describe, expect, it } from "vitest";
import { CHAINED_CALL_CUE_LANGUAGES, chainedCallCues, connectionCuesForStart } from "./connection-cues.js";
import { FAST_VOICE_OPENING_LANGUAGES, fastVoiceCues } from "./fast-voice-opening.js";

const ENGLISH = ["Just a moment, connecting.", "Listening, go ahead!"];
const FRENCH = ["Un instant, connexion en cours.", "Je vous écoute, allez-y !"];

describe("a chained call's cues", () => {
  it("are the voice bot's English, unchanged, for a call in English or with no language", () => {
    expect(chainedCallCues()).toEqual(ENGLISH);
    expect(chainedCallCues("en")).toEqual(ENGLISH);
    expect(chainedCallCues("en-GB")).toEqual(ENGLISH);
  });

  it("are said in French on a call in French, a regional tag and odd casing included", () => {
    expect(chainedCallCues("fr")).toEqual(FRENCH);
    expect(chainedCallCues("fr-CA")).toEqual(FRENCH);
    expect(chainedCallCues(" FR ")).toEqual(FRENCH);
  });

  it("have words of their own in each language a Fast voice call opens in", () => {
    expect(CHAINED_CALL_CUE_LANGUAGES.toSorted()).toEqual(FAST_VOICE_OPENING_LANGUAGES.toSorted());
    for (const language of CHAINED_CALL_CUE_LANGUAGES) {
      const [connecting, listening] = chainedCallCues(language);
      expect(connecting, language).not.toBe(listening);
      if (language !== "en") {
        expect(connecting, language).not.toBe(ENGLISH[0]);
        expect(listening, language).not.toBe(ENGLISH[1]);
      }
    }
    expect(chainedCallCues("de")).toEqual([
      "Einen Moment, die Verbindung wird hergestellt.",
      "Ich höre zu, los geht's!",
    ]);
    expect(chainedCallCues("pt-BR")).toEqual(["Um momento, conexão em curso.", "Pronto, pode falar!"]);
  });

  it("fall back to English for any other language, and for a value that is not one", () => {
    // A name an object's prototype holds is not a language either.
    for (const language of ["ja", "pl", "xx", "", "  ", "constructor", "__proto__"]) {
      expect(chainedCallCues(language), language).toEqual(ENGLISH);
    }
  });
});

describe("the cues a start of a call is given", () => {
  const fastVoice = { cues: fastVoiceCues("Ada", true, "fr") };

  it("are a new chained call's in its language", () => {
    expect(connectionCuesForStart({ language: "fr" })).toEqual(FRENCH);
    expect(connectionCuesForStart({ language: "ja" })).toEqual(ENGLISH);
    expect(connectionCuesForStart({})).toEqual(ENGLISH);
  });

  it("are a new Fast voice call's own, never a chained call's, and none when its voice bot does not speak them", () => {
    expect(connectionCuesForStart({ realtime: fastVoice, language: "fr" })).toEqual(fastVoice.cues);
    expect(connectionCuesForStart({ realtime: {}, language: "fr" })).toBeUndefined();
  });

  it("are none on a reconnect of a call that was given cues, chained or Fast voice", () => {
    expect(connectionCuesForStart({ reconnecting: { connectionCues: FRENCH }, language: "fr" })).toEqual([]);
    expect(connectionCuesForStart({ reconnecting: { connectionCues: [] }, language: "fr" })).toEqual([]);
    // A reconnect that resolved no Fast voice session, or did: the call's record decides, not this start.
    expect(connectionCuesForStart({ reconnecting: { connectionCues: fastVoice.cues }, realtime: fastVoice })).toEqual(
      [],
    );
  });

  it("leave a reconnect of a call that was given none to the voice bot's own, as before", () => {
    expect(connectionCuesForStart({ reconnecting: {}, language: "fr" })).toBeUndefined();
    expect(connectionCuesForStart({ reconnecting: {}, realtime: fastVoice })).toBeUndefined();
  });
});
