/**
 * The one voice unnamed speech speaks with (a spoken reply, a call, audio_say): the speech settings' voice for the
 * provider, else its house voice, so ElevenLabs never speaks with no voice, which the voice service refuses.
 */
import { describe, expect, it } from "vitest";
import { HOUSE_SPEECH_VOICES } from "../canon/voice-speech-models.js";
import { speaksWithoutANamedVoice, unnamedSpeechVoice, unnamedSpeechVoiceOf } from "./unnamed-speech-voice.js";

describe("the voice unnamed speech speaks with", () => {
  it("is the speech settings' voice for the provider, else its house voice", () => {
    expect(unnamedSpeechVoice({}, "elevenlabs")).toBe(HOUSE_SPEECH_VOICES.elevenlabs);
    expect(unnamedSpeechVoice({}, "openai")).toBe(HOUSE_SPEECH_VOICES.openai);
    expect(unnamedSpeechVoice({ messages: { tts: { elevenlabs: { voiceId: "settings-voice" } } } }, "elevenlabs")).toBe(
      "settings-voice",
    );
    expect(unnamedSpeechVoice({ messages: { tts: { openai: { voice: "nova" } } } }, "openai")).toBe("nova");
    // xAI has neither: the voice service speaks its own default there.
    expect(unnamedSpeechVoice({}, "xai")).toBeUndefined();
    // A provider that always has one, as a value: a blank settings voice is no voice.
    expect(unnamedSpeechVoiceOf({ messages: { tts: { elevenlabs: { voiceId: "  " } } } }, "elevenlabs")).toBe(
      HOUSE_SPEECH_VOICES.elevenlabs,
    );
  });

  it("can speak on every call provider with no voice named: ElevenLabs by its house voice, the others by their own", () => {
    for (const provider of ["elevenlabs", "openai", "xai"]) {
      expect(speaksWithoutANamedVoice({}, provider), provider).toBe(true);
    }
  });
});
