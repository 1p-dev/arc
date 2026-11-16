/**
 * The voice a call speaks with when nothing names one (mai roll 95): the speech settings' voice for the provider, else
 * its house voice, so a call never starts on ElevenLabs with no voice, which the voice service refuses.
 */
import { describe, expect, it } from "vitest";
import { HOUSE_SPEECH_VOICES } from "../canon/voice-speech-models.js";
import { unnamedSpeechVoice, speaksWithoutANamedVoice } from "./call-speech-voice.js";

describe("a call's voice when nothing names one", () => {
  it("is the speech settings' voice for the provider, else its house voice", () => {
    expect(unnamedSpeechVoice({}, "elevenlabs")).toBe(HOUSE_SPEECH_VOICES.elevenlabs);
    expect(unnamedSpeechVoice({}, "openai")).toBe(HOUSE_SPEECH_VOICES.openai);
    expect(unnamedSpeechVoice({ messages: { tts: { elevenlabs: { voiceId: "settings-voice" } } } }, "elevenlabs")).toBe(
      "settings-voice",
    );
    expect(unnamedSpeechVoice({ messages: { tts: { openai: { voice: "nova" } } } }, "openai")).toBe("nova");
    // xAI has neither: the voice service speaks its own default there.
    expect(unnamedSpeechVoice({}, "xai")).toBeUndefined();
  });

  it("can speak on every call provider with no voice named: ElevenLabs by its house voice, the others by their own", () => {
    for (const provider of ["elevenlabs", "openai", "xai"]) {
      expect(speaksWithoutANamedVoice({}, provider), provider).toBe(true);
    }
  });
});
