// The per-provider speech defaults have one owner each. The speech models
// (spoken replies and narration) are the model catalogue's `speech` and
// `narration` defaults; live-call transcription is voice-speech-models.ts's.
// Three readers in the runtime: voice_setup (what it stores as an agent's
// ttsModel), the live-call start (what a call speaks with when nothing is
// stored) and audio_say (what it renders with). Two copies cannot import
// either: the Voice settings page's defaults in the UI and the voice-bot's env
// defaults in Python. Their literals are pinned here by source, against the
// catalogue read by purpose, so the copies cannot drift the way audio_say's
// Turbo fallback drifted from the Flash that voice_setup stored (#802).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import { bundledCatalogue } from "../catalog/catalogue-holder.js";
import {
  defaultVoiceSpeechModel,
  isNarrationModelAlias,
  NARRATION_MODEL_ALIAS,
  VOICE_SPEECH_MODELS,
} from "./voice-speech-models.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..", "..");
const read = (...parts: string[]) => fs.readFileSync(path.join(repoRoot, ...parts), "utf8");

const reply = (provider: string) => realCatalogue.kindDefault("speech", provider, "speech");
const narration = (provider: string) => realCatalogue.kindDefault("speech", provider, "narration");

describe("the speech defaults", () => {
  it("gives each voice provider a reply model and a narration model in the catalogue", () => {
    for (const provider of ["elevenlabs", "openai"]) {
      expect(reply(provider).id, provider).toBeTruthy();
      expect(narration(provider).id, provider).toBeTruthy();
    }
    // ElevenLabs' reply model is its real-time one and its narration model its
    // expressive one, which is documented as unsuitable for real-time use, so
    // the two are different rows there.
    expect(narration("elevenlabs").id).not.toBe(reply("elevenlabs").id);
  });

  it("keeps live-call transcription here, for each voice provider", () => {
    expect(Object.keys(VOICE_SPEECH_MODELS).toSorted()).toEqual(["elevenlabs", "openai"]);
    for (const models of Object.values(VOICE_SPEECH_MODELS)) {
      expect(Object.keys(models)).toEqual(["stt"]);
    }
  });

  it("answers a provider in any case, and nothing for one it does not know", () => {
    expect(defaultVoiceSpeechModel(" ElevenLabs ", "stt")).toBe(VOICE_SPEECH_MODELS.elevenlabs.stt);
    expect(defaultVoiceSpeechModel("openai", "stt")).toBe(VOICE_SPEECH_MODELS.openai.stt);
    expect(defaultVoiceSpeechModel("deepgram", "stt")).toBeUndefined();
  });

  it("reads the narration alias whatever its case or padding, and nothing else", () => {
    expect(isNarrationModelAlias(NARRATION_MODEL_ALIAS)).toBe(true);
    expect(isNarrationModelAlias(" Narration ")).toBe(true);
    expect(isNarrationModelAlias(narration("elevenlabs").id)).toBe(false);
    expect(isNarrationModelAlias("")).toBe(false);
    expect(isNarrationModelAlias(undefined)).toBe(false);
  });
});

describe("one owner", () => {
  // Every speech id the catalogue gives the voice providers, their dropped ids,
  // and the canon's own transcription ids.
  const spelled = [
    ...["elevenlabs", "openai"].flatMap((provider) => {
      const block = bundledCatalogue().providers.find((entry) => entry.id === provider)?.kinds?.speech;
      return [
        ...realCatalogue.kindRows("speech", provider).map((row) => row.id),
        ...Object.keys(block?.superseded ?? {}),
      ];
    }),
    ...Object.values(VOICE_SPEECH_MODELS).map((models) => models.stt),
  ];

  it("names the ids it guards", () => {
    expect(spelled.length).toBeGreaterThan(4);
  });

  it.each([
    ["runtime/src/voice/audio-say-tool.ts"],
    ["runtime/src/voice/setup-tool.ts"],
    ["runtime/src/gateway/server-methods/voice.ts"],
  ])("%s reads the defaults instead of spelling them", (file) => {
    const source = read(...file.split("/"));
    expect(source).toContain("canon/voice-speech-models.js");
    expect(source).toContain("catalog/curated-models.js");
    for (const id of spelled) {
      expect(source, `${file} spells ${id}`).not.toContain(`"${id}"`);
    }
  });

  it("the Voice settings page starts from the same ElevenLabs models", () => {
    const source = read("ui", "src", "contexts", "VoiceSettingsContext.tsx");
    const defaults = source.slice(source.indexOf("export const defaultVoiceSettings"));
    expect(defaults).toMatch(/ttsProvider: "elevenlabs",/);
    expect(defaults).toContain(`sttModel: "${VOICE_SPEECH_MODELS.elevenlabs.stt}",`);
    expect(defaults).toContain(`ttsModel: "${reply("elevenlabs").id}",`);
  });

  it("the voice-bot's env defaults name the same ElevenLabs models", () => {
    const source = read("services", "voice-bot", "src", "voice_bot", "config.py");
    expect(source).toContain(`os.getenv("VOICE_DEFAULT_STT_PROVIDER", "elevenlabs")`);
    expect(source).toContain(`os.getenv("VOICE_DEFAULT_STT_MODEL", "${VOICE_SPEECH_MODELS.elevenlabs.stt}")`);
    expect(source).toContain(`os.getenv("VOICE_DEFAULT_TTS_PROVIDER", "elevenlabs")`);
    expect(source).toContain(`os.getenv("VOICE_DEFAULT_TTS_MODEL", "${reply("elevenlabs").id}")`);
  });
});
