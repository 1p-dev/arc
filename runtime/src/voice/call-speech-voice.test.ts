/**
 * The voice a call speaks with when nothing names one (mai roll 95): the speech settings' voice for the provider, else
 * its house voice, so a call never starts on ElevenLabs with no voice, which the voice service refuses.
 */
import { describe, expect, it } from "vitest";
import { HOUSE_SPEECH_VOICES } from "../canon/voice-speech-models.js";
import { callDefaultVoice, speaksWithoutANamedVoice } from "./call-speech-voice.js";

describe("a call's voice when nothing names one", () => {
  it("is the speech settings' voice for the provider, else its house voice", () => {
    expect(callDefaultVoice({}, "elevenlabs")).toBe(HOUSE_SPEECH_VOICES.elevenlabs);
    expect(callDefaultVoice({}, "openai")).toBe(HOUSE_SPEECH_VOICES.openai);
    expect(callDefaultVoice({ messages: { tts: { elevenlabs: { voiceId: "settings-voice" } } } }, "elevenlabs")).toBe(
      "settings-voice",
    );
    expect(callDefaultVoice({ messages: { tts: { openai: { voice: "nova" } } } }, "openai")).toBe("nova");
    // xAI has neither: the voice service speaks its own default there.
    expect(callDefaultVoice({}, "xai")).toBeUndefined();
  });

  it("can speak on every call provider with no voice named: ElevenLabs by its house voice, the others by their own", () => {
    for (const provider of ["elevenlabs", "openai", "xai"]) {
      expect(speaksWithoutANamedVoice({}, provider), provider).toBe(true);
    }
  });
});
