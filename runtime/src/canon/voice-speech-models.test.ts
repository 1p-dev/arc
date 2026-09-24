// The per-provider speech defaults have one owner: the model catalogue, whose
// `speech`, `narration` and `realtime-transcription` defaults are the reply,
// narration and live-call transcription models. The runtime reads them in
// voice_setup (what it stores as an agent's ttsModel), the live-call start
// (what a call speaks with when nothing is stored), fast voice and audio_say
// (what it renders with). The Voice settings page reads them over
// `voice.models`. One copy cannot: the voice-bot's env defaults in Python. Its
// literals are pinned here by source, against the catalogue read by purpose,
// so the copy cannot drift the way audio_say's Turbo fallback drifted from the
// Flash that voice_setup stored (#802).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { realCatalogue, useFixtureCatalogue } from "../../test/helpers/models.js";
import type { ModelKind } from "../catalog/catalogue-format.js";
import { bundledCatalogue } from "../catalog/catalogue-holder.js";
import {
  isNarrationModelAlias,
  NARRATION_MODEL_ALIAS,
  realtimeVoiceDetailsFor,
  realtimeVoicesFor,
} from "./voice-speech-models.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..", "..");
const read = (...parts: string[]) => fs.readFileSync(path.join(repoRoot, ...parts), "utf8");

const reply = (provider: string) => realCatalogue.kindDefault("speech", provider, "speech");
const narration = (provider: string) => realCatalogue.kindDefault("speech", provider, "narration");
const liveTranscription = (provider: string) =>
  realCatalogue.kindDefault("transcription", provider, "realtime-transcription");
const realtimeModel = (provider: string) => realCatalogue.kindDefault("realtime", provider, "realtime-voice");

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

  it("gives each voice provider a live transcription model that streams", () => {
    for (const provider of ["elevenlabs", "openai"]) {
      expect(liveTranscription(provider).row.realtime, provider).toBe(true);
    }
  });

  it("names a provider's live-call voices from its realtime row, and none where voices are the account's", () => {
    expect(realtimeVoicesFor("openai")).toEqual(realtimeModel("openai").row.voices);
    expect(realtimeVoicesFor("elevenlabs")).toBeUndefined();
  });

  it("reads the narration alias whatever its case or padding, and nothing else", () => {
    expect(isNarrationModelAlias(NARRATION_MODEL_ALIAS)).toBe(true);
    expect(isNarrationModelAlias(" Narration ")).toBe(true);
    expect(isNarrationModelAlias(narration("elevenlabs").id)).toBe(false);
    expect(isNarrationModelAlias("")).toBe(false);
    expect(isNarrationModelAlias(undefined)).toBe(false);
  });
});

describe("what the provider states about its live-call voices", () => {
  // The fixture's easy-fixture-l8 provider states facts about two of its three
  // realtime voices; easy-fixture-l6's realtime row states none.
  useFixtureCatalogue();

  it("reads the realtime default's voiceDetails, keyed by voice, and nothing for a voice it states nothing about", () => {
    const details = realtimeVoiceDetailsFor("easy-fixture-l8");
    expect(Object.keys(details ?? {}).toSorted()).toEqual(["voice-one", "voice-two"]);
    expect(details?.["voice-one"]).toEqual({
      gender: "female",
      accent: "Fixture",
      description: "Bright and quick",
      useCases: ["Support", "Narration"],
    });
    expect(details?.["voice-three"]).toBeUndefined();
    expect(realtimeVoicesFor("easy-fixture-l8")).toContain("voice-three");
  });

  it("answers empty for a row that states nothing, and undefined for a provider with no realtime model", () => {
    expect(realtimeVoiceDetailsFor("easy-fixture-l6")).toEqual({});
    expect(realtimeVoiceDetailsFor("easy-fixture-api")).toBeUndefined();
  });

  it("hands out a copy, so a caller cannot change the catalogue's", () => {
    const first = realtimeVoiceDetailsFor("easy-fixture-l8");
    first?.["voice-one"]?.useCases?.push("Changed");
    expect(realtimeVoiceDetailsFor("easy-fixture-l8")?.["voice-one"]?.useCases).toEqual(["Support", "Narration"]);
  });
});

describe("one owner", () => {
  // Every speech, transcription and realtime id the catalogue gives the voice
  // providers, and their dropped ids.
  const kinds: ModelKind[] = ["speech", "transcription", "realtime"];
  const spelled = ["elevenlabs", "openai"].flatMap((provider) =>
    kinds.flatMap((kind) => [
      ...realCatalogue.kindRows(kind, provider).map((row) => row.id),
      ...Object.keys(
        bundledCatalogue().providers.find((entry) => entry.id === provider)?.kinds?.[kind]?.superseded ?? {},
      ),
    ]),
  );

  it("names the ids it guards", () => {
    expect(spelled.length).toBeGreaterThan(4);
  });

  it.each([
    ["runtime/src/voice/audio-say-tool.ts"],
    ["runtime/src/voice/setup-tool.ts"],
    ["runtime/src/gateway/server-methods/voice.ts"],
    ["runtime/src/voice/realtime-mode.ts"],
    ["runtime/src/voice/voice-models.ts"],
  ])("%s reads the defaults instead of spelling them", (file) => {
    const source = read(...file.split("/"));
    // It reads them from the catalogue: directly, through the installation's
    // voice models (voice-models.ts, which read it), or through the canon's readers.
    expect(source).toMatch(/catalog\/curated-models\.js|voice-models\.js|canon\/voice-speech-models\.js/);
    for (const id of spelled) {
      expect(source, `${file} spells ${id}`).not.toContain(`"${id}"`);
    }
  });

  it.each([["ui/src/contexts/VoiceSettingsContext.tsx"], ["ui/src/components/voice/VoiceConfigurationForm.tsx"]])(
    "%s reads voice.models instead of spelling models",
    (file) => {
      const source = read(...file.split("/"));
      expect(source).toContain("@/gateway/voiceGatewayApi");
      for (const id of spelled) {
        expect(source, `${file} spells ${id}`).not.toContain(`"${id}"`);
      }
    },
  );

  it("the Voice settings page starts on ElevenLabs, with the catalogue's models", () => {
    const source = read("ui", "src", "contexts", "VoiceSettingsContext.tsx");
    // The first-run provider is one named constant, used for both directions.
    expect(source).toMatch(/const FIRST_RUN_VOICE_PROVIDER = "elevenlabs";/);
    const defaults = source.slice(source.indexOf("export const defaultVoiceSettings"));
    expect(defaults).toMatch(/sttProvider: FIRST_RUN_VOICE_PROVIDER,/);
    expect(defaults).toMatch(/ttsProvider: FIRST_RUN_VOICE_PROVIDER,/);
    // Empty until voice.models fills in the provider's defaults.
    expect(defaults).toContain(`sttModel: "",`);
    expect(defaults).toContain(`ttsModel: "",`);
  });

  it("the voice-bot's env defaults name the same ElevenLabs models, through speech_models", () => {
    const source = read("services", "voice-bot", "src", "voice_bot", "config.py");
    expect(source).toContain(`os.getenv("VOICE_DEFAULT_STT_PROVIDER", "elevenlabs")`);
    expect(source).toContain(`os.getenv("VOICE_DEFAULT_STT_MODEL", ELEVENLABS_STT)`);
    expect(source).toContain(`os.getenv("VOICE_DEFAULT_TTS_PROVIDER", "elevenlabs")`);
    expect(source).toContain(`os.getenv("VOICE_DEFAULT_TTS_MODEL", ELEVENLABS_REPLY_TTS)`);
  });

  it("the voice-bot's speech_models holds the catalogue's defaults, by purpose, and is its only home for them", () => {
    // voice_bot/speech_models.py is the one module in the voice-bot that spells
    // a model id (its own test_speech_models.py pins that). Here each value is
    // pinned to the model catalogue by what it is for.
    const source = read("services", "voice-bot", "src", "voice_bot", "speech_models.py");
    const constant = (name: string) => source.match(new RegExp(`^${name} = "([^"]+)"$`, "m"))?.[1];
    expect(constant("ELEVENLABS_STT")).toBe(liveTranscription("elevenlabs").id);
    expect(constant("ELEVENLABS_REPLY_TTS")).toBe(reply("elevenlabs").id);
    expect(constant("OPENAI_STT")).toBe(liveTranscription("openai").id);
    // The unified realtime path transcribes the caller with the live transcription model.
    expect(constant("OPENAI_REALTIME_INPUT_TRANSCRIPTION")).toBe(liveTranscription("openai").id);
    expect(constant("OPENAI_REALTIME")).toBe(realtimeModel("openai").id);
    // A chained call's server-VAD session takes exactly OpenAI's transcription
    // rows that stream.
    const set = source.match(/^OPENAI_STT_SERVER_VAD = frozenset\(\{([^}]*)\}\)$/m)?.[1];
    expect(
      set
        ?.split(",")
        .map((item) => item.trim().replace(/^"|"$/g, ""))
        .filter(Boolean)
        .toSorted(),
    ).toEqual(
      realCatalogue
        .kindRows("transcription", "openai")
        .filter((row) => row.row.realtime)
        .map((row) => row.id)
        .toSorted(),
    );
  });
});
