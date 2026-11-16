/**
 * What each row of a voice list says it is used for (Admin › Voice Models'
 * "Used for" line), on the canon's call providers.
 */
import { describe, expect, it } from "vitest";
import { FAST_VOICE_PROVIDER, VOICE_CALL_PROVIDERS } from "../canon/voice-speech-models.js";
import { voiceListRowUses } from "./voice-list-uses.js";

const CANON = { calls: VOICE_CALL_PROVIDERS, fastVoice: [FAST_VOICE_PROVIDER] };

describe("a voice list row's uses", () => {
  it("on Speech: spoken replies, and a call's speaking where calls run on the provider; Microsoft replies only", () => {
    expect(voiceListRowUses("spoken-replies", { provider: "elevenlabs" }, CANON)).toEqual([
      "spoken-replies",
      "calls-speaking",
    ]);
    expect(voiceListRowUses("spoken-replies", { provider: "openai" }, CANON)).toEqual([
      "spoken-replies",
      "calls-speaking",
    ]);
    expect(voiceListRowUses("spoken-replies", { provider: "microsoft" }, CANON)).toEqual(["spoken-replies"]);
  });

  it("on Transcription: voice notes, and a call's listening for a streaming model of a call provider", () => {
    expect(voiceListRowUses("transcription", { provider: "openai", streams: true }, CANON)).toEqual([
      "voice-notes",
      "calls-listening",
    ]);
    expect(voiceListRowUses("transcription", { provider: "elevenlabs", streams: false }, CANON)).toEqual([
      "voice-notes",
    ]);
    // Deepgram's model streams, but no call runs on Deepgram.
    expect(voiceListRowUses("transcription", { provider: "deepgram", streams: true }, CANON)).toEqual(["voice-notes"]);
  });

  it("on Live calls: both directions of a call, and Fast voice on its one provider", () => {
    expect(voiceListRowUses("live-voice", { provider: "openai" }, CANON)).toEqual([
      "calls-listening",
      "calls-speaking",
      "fast-voice",
    ]);
    expect(voiceListRowUses("live-voice", { provider: "xai" }, CANON)).toEqual(["calls-listening", "calls-speaking"]);
  });

  it("is nothing for a list that is not a voice one", () => {
    expect(voiceListRowUses("image-generation", { provider: "openai" }, CANON)).toBeUndefined();
  });
});
