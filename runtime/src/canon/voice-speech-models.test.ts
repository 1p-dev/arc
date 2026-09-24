// The per-provider speech defaults have one owner, voice-speech-models.ts, and
// three readers in the runtime: voice_setup (what it stores as an agent's
// ttsModel), the live-call start (what a call speaks with when nothing is
// stored) and audio_say (what it renders with). Two copies cannot import it:
// the Voice settings page's defaults in the UI and the voice-bot's env
// defaults in Python. Their literals are pinned here by source, so the copies
// cannot drift the way audio_say's Turbo fallback drifted from the Flash that
// voice_setup stored (#802).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  defaultVoiceSpeechModel,
  isNarrationModelAlias,
  NARRATION_MODEL_ALIAS,
  VOICE_SPEECH_MODELS,
} from "./voice-speech-models.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..", "..");
const read = (...parts: string[]) => fs.readFileSync(path.join(repoRoot, ...parts), "utf8");

describe("the speech defaults", () => {
  it("keeps Flash for replies and v3 for narration on ElevenLabs", () => {
    // Flash is ElevenLabs' real-time model; v3 is the expressive one and is
    // documented as unsuitable for real-time use, so it is never the reply default.
    expect(VOICE_SPEECH_MODELS.elevenlabs).toEqual({
      stt: "scribe_v2_realtime",
      reply: "eleven_flash_v2_5",
      narration: "eleven_v3",
    });
    expect(VOICE_SPEECH_MODELS.openai).toEqual({
      stt: "gpt-4o-mini-transcribe",
      reply: "gpt-4o-mini-tts",
      narration: "gpt-4o-mini-tts",
    });
  });

  it("answers a provider in any case, and nothing for one it does not know", () => {
    expect(defaultVoiceSpeechModel(" ElevenLabs ", "reply")).toBe("eleven_flash_v2_5");
    expect(defaultVoiceSpeechModel("openai", "stt")).toBe("gpt-4o-mini-transcribe");
    expect(defaultVoiceSpeechModel("deepgram", "reply")).toBeUndefined();
  });

  it("reads the narration alias whatever its case or padding, and nothing else", () => {
    expect(isNarrationModelAlias(NARRATION_MODEL_ALIAS)).toBe(true);
    expect(isNarrationModelAlias(" Narration ")).toBe(true);
    expect(isNarrationModelAlias("eleven_v3")).toBe(false);
    expect(isNarrationModelAlias("")).toBe(false);
    expect(isNarrationModelAlias(undefined)).toBe(false);
  });
});

describe("one owner", () => {
  const spelled = Object.values(VOICE_SPEECH_MODELS)
    .flatMap((row) => Object.values(row))
    .filter((id) => id.startsWith("eleven_") || id.startsWith("scribe_"));

  it.each([
    ["runtime/src/voice/audio-say-tool.ts"],
    ["runtime/src/voice/setup-tool.ts"],
    ["runtime/src/gateway/server-methods/voice.ts"],
  ])("%s imports the defaults instead of spelling them", (file) => {
    const source = read(...file.split("/"));
    expect(source).toContain("canon/voice-speech-models.js");
    for (const id of [...spelled, "eleven_turbo_v2_5"]) {
      expect(source, `${file} spells ${id}`).not.toContain(`"${id}"`);
    }
  });

  it("the Voice settings page starts from the same ElevenLabs models", () => {
    const source = read("ui", "src", "contexts", "VoiceSettingsContext.tsx");
    const defaults = source.slice(source.indexOf("export const defaultVoiceSettings"));
    expect(defaults).toMatch(/ttsProvider: "elevenlabs",/);
    expect(defaults).toContain(`sttModel: "${VOICE_SPEECH_MODELS.elevenlabs.stt}",`);
    expect(defaults).toContain(`ttsModel: "${VOICE_SPEECH_MODELS.elevenlabs.reply}",`);
  });

  it("the voice-bot's env defaults name the same ElevenLabs models", () => {
    const source = read("services", "voice-bot", "src", "voice_bot", "config.py");
    expect(source).toContain(`os.getenv("VOICE_DEFAULT_STT_PROVIDER", "elevenlabs")`);
    expect(source).toContain(`os.getenv("VOICE_DEFAULT_STT_MODEL", "${VOICE_SPEECH_MODELS.elevenlabs.stt}")`);
    expect(source).toContain(`os.getenv("VOICE_DEFAULT_TTS_PROVIDER", "elevenlabs")`);
    expect(source).toContain(`os.getenv("VOICE_DEFAULT_TTS_MODEL", "${VOICE_SPEECH_MODELS.elevenlabs.reply}")`);
  });
});
