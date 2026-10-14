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
  HOUSE_SPEECH_VOICES,
  isNarrationModelAlias,
  LIVE_CALL_SPEECH_SOCKET,
  NARRATION_MODEL_ALIAS,
  realtimeVoiceDetailsFor,
  realtimeVoicesFor,
  speaksOnLiveCalls,
  speechVoiceSettingsToSend,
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
    // expressive one, which the live-call socket does not serve, so the two
    // are different rows there.
    expect(narration("elevenlabs").id).not.toBe(reply("elevenlabs").id);
    for (const provider of ["elevenlabs", "openai"]) {
      expect(speaksOnLiveCalls(provider, reply(provider).row), provider).toBe(true);
    }
    expect(speaksOnLiveCalls("elevenlabs", narration("elevenlabs").row)).toBe(false);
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

describe("the socket a live call speaks over", () => {
  const elevenlabs = () => realCatalogue.kindRows("speech", "elevenlabs");

  it("takes a row its provider's live socket serves, or one that does not say, or any where no socket bounds the call", () => {
    const socket = LIVE_CALL_SPEECH_SOCKET.elevenlabs;
    expect(socket).toBe("text-to-speech");
    expect(speaksOnLiveCalls("elevenlabs", { sockets: [socket] })).toBe(true);
    expect(speaksOnLiveCalls(" ElevenLabs ", { sockets: ["text-to-dialogue"] })).toBe(false);
    expect(speaksOnLiveCalls("elevenlabs", { sockets: [] })).toBe(false);
    // Unknown is sent as before.
    expect(speaksOnLiveCalls("elevenlabs", {})).toBe(true);
    // OpenAI's live replies go to its HTTP speech endpoint: no socket bounds them.
    expect(speaksOnLiveCalls("openai", { sockets: [] })).toBe(true);
    expect(speaksOnLiveCalls("constructor", { sockets: [] })).toBe(true);
  });

  it("knows every ElevenLabs speech row's sockets, and offers live calls at least the reply default", () => {
    expect(
      elevenlabs().every((row) => Array.isArray(row.row.sockets)),
      "every row states its sockets",
    ).toBe(true);
    const live = elevenlabs().filter((row) => speaksOnLiveCalls("elevenlabs", row.row));
    expect(live.map((row) => row.id)).toContain(reply("elevenlabs").id);
    // The rows served only on the Text to Dialogue socket are off live calls.
    expect(elevenlabs().some((row) => !speaksOnLiveCalls("elevenlabs", row.row))).toBe(true);
  });

  it("is the socket the voice-bot's ElevenLabs speech service opens", () => {
    // pipecat's ElevenLabsTTSService opens /v1/text-to-speech/{voice}/multi-stream-input,
    // the Text to Speech socket; its Text to Dialogue socket would need another
    // service. When the voice-bot moves, LIVE_CALL_SPEECH_SOCKET moves with it.
    const source = read("services", "voice-bot", "src", "voice_bot", "providers.py");
    expect(source).toContain("class GuardedElevenLabsTTSService(ElevenLabsTTSService):");
    const build = source.slice(source.indexOf("def build_tts_service("));
    expect(build.slice(0, build.indexOf('if provider == "openai"'))).toContain("return GuardedElevenLabsTTSService(");
    expect(source).not.toMatch(/text-to-dialogue|ElevenLabsHttpTTSService/);
  });
});

describe("the voice settings a speech request sends", () => {
  const all = { stability: 0.5, similarity_boost: 0.75, style: 0, use_speaker_boost: true, speed: 1 };
  const listing = () => realCatalogue.kindRows("speech", "elevenlabs").filter((row) => row.row.voiceSettings);

  it("sends every setting, unchanged, to a row that does not list them, and to a model the catalogue does not know", () => {
    const unlisted = realCatalogue.kindRows("speech", "elevenlabs").filter((row) => !row.row.voiceSettings);
    // Today's reply default is such a row: its request bodies are what they were.
    expect(unlisted.map((row) => row.id)).toContain(reply("elevenlabs").id);
    for (const row of unlisted) {
      expect(speechVoiceSettingsToSend("elevenlabs", row.id, all, "test"), row.id).toBe(all);
    }
    expect(speechVoiceSettingsToSend("elevenlabs", "a-model-nobody-knows", all, "test")).toBe(all);
    expect(speechVoiceSettingsToSend("openai", reply("openai").id, all, "test")).toBe(all);
  });

  it("sends a row that lists its settings only those, for its own id and for an id it supersedes", () => {
    expect(listing().length).toBeGreaterThan(0);
    for (const row of listing()) {
      const accepted = row.row.voiceSettings ?? [];
      const sent = speechVoiceSettingsToSend("elevenlabs", row.id, all, "test");
      expect(Object.keys(sent).toSorted(), row.id).toEqual(accepted.filter((name) => name in all).toSorted());
    }
    const superseded = Object.entries(
      bundledCatalogue().providers.find((entry) => entry.id === "elevenlabs")?.kinds?.speech?.superseded ?? {},
    ).find(([, successor]) => listing().some((row) => row.id === successor));
    expect(superseded, "a superseded id whose successor lists its settings").toBeDefined();
    const [old, successor] = superseded!;
    expect(speechVoiceSettingsToSend("elevenlabs", old, all, "test")).toEqual(
      speechVoiceSettingsToSend("elevenlabs", successor, all, "test"),
    );
  });
});

describe("what the provider states about its live-call voices", () => {
  // The fixture's player-one-fixture-l8 provider states facts about two of its three
  // realtime voices; player-one-fixture-l6's realtime row states none.
  useFixtureCatalogue();

  it("reads the realtime default's voiceDetails, keyed by voice, and nothing for a voice it states nothing about", () => {
    const details = realtimeVoiceDetailsFor("player-one-fixture-l8");
    expect(Object.keys(details ?? {}).toSorted()).toEqual(["voice-one", "voice-two"]);
    expect(details?.["voice-one"]).toEqual({
      gender: "female",
      accent: "Fixture",
      description: "Bright and quick",
      useCases: ["Support", "Narration"],
    });
    expect(details?.["voice-three"]).toBeUndefined();
    expect(realtimeVoicesFor("player-one-fixture-l8")).toContain("voice-three");
  });

  it("answers empty for a row that states nothing, and undefined for a provider with no realtime model", () => {
    expect(realtimeVoiceDetailsFor("player-one-fixture-l6")).toEqual({});
    expect(realtimeVoiceDetailsFor("player-one-fixture-api")).toBeUndefined();
  });

  it("hands out a copy, so a caller cannot change the catalogue's", () => {
    const first = realtimeVoiceDetailsFor("player-one-fixture-l8");
    first?.["voice-one"]?.useCases?.push("Changed");
    expect(realtimeVoiceDetailsFor("player-one-fixture-l8")?.["voice-one"]?.useCases).toEqual(["Support", "Narration"]);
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

  it("the Voice settings page's default voice for each provider is the runtime's house voice", () => {
    // The page cannot import the canon, so its copy is read by source. The
    // ElevenLabs default must be a voice every plan renders: the page's old
    // default, Rachel, was refused on a free plan and spoke nothing.
    const source = read("ui", "src", "lib", "voice-providers.ts");
    for (const [provider, voice] of Object.entries(HOUSE_SPEECH_VOICES)) {
      const block = source.slice(source.indexOf(`  ${provider}: {`));
      expect(block.slice(0, block.indexOf("\n  },")), provider).toContain(`defaultVoice: "${voice}",`);
    }
    expect(source).not.toContain("21m00Tcm4TlvDq8ikWAM");
  });

  it("the voice-bot's env defaults name the same ElevenLabs models, through speech_models", () => {
    const source = read("services", "voice-bot", "src", "voice_bot", "config.py");
    expect(source).toContain(`os.getenv("VOICE_DEFAULT_STT_PROVIDER", "elevenlabs")`);
    expect(source).toContain(`os.getenv("VOICE_DEFAULT_STT_MODEL", ELEVENLABS_STT)`);
    expect(source).toContain(`os.getenv("VOICE_DEFAULT_TTS_PROVIDER", "elevenlabs")`);
    expect(source).toContain(`os.getenv("VOICE_DEFAULT_TTS_MODEL", ELEVENLABS_REPLY_TTS)`);
  });

  it("the bundled OpenAI transcription skill defaults to the catalogue's OpenAI file transcription model", () => {
    // A shell script cannot read the catalogue, so its default is pinned
    // here, and neither it nor its SKILL.md may name an id the catalogue has
    // superseded: OpenAI removes those from the API (#819).
    const skill = ["runtime", "assets", "skills", "openai-whisper-api"];
    const script = read(...skill, "scripts", "transcribe.sh");
    expect(script.match(/^model="([^"]+)"$/m)?.[1]).toBe(
      realCatalogue.kindDefault("transcription", "openai", "transcription").id,
    );
    const superseded = Object.keys(
      bundledCatalogue().providers.find((entry) => entry.id === "openai")?.kinds?.transcription?.superseded ?? {},
    );
    expect(superseded.length).toBeGreaterThan(0);
    for (const source of [script, read(...skill, "SKILL.md")]) {
      for (const id of superseded) {
        expect(source).not.toContain(id);
      }
    }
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
    // The unified realtime path (Fast voice) transcribes the caller with an id
    // the catalogue supersedes by its live transcription model, not with that
    // model: Pipecat 0.0.105 cannot parse OpenAI's session reply for it (the
    // reply carries `languages`), and the call goes silent. OpenAI removes the
    // old id on 26 Feb 2027; pin it back to the live transcription model once
    // the voice-bot's Pipecat reads `languages`.
    const supersededTranscription =
      bundledCatalogue().providers.find((entry) => entry.id === "openai")?.kinds?.transcription?.superseded ?? {};
    const realtimeInputTranscription = constant("OPENAI_REALTIME_INPUT_TRANSCRIPTION") ?? "";
    expect(Object.hasOwn(supersededTranscription, realtimeInputTranscription), realtimeInputTranscription).toBe(true);
    expect(supersededTranscription[realtimeInputTranscription]).toBe(liveTranscription("openai").id);
    expect(read("services", "voice-bot", "src", "voice_bot", "providers.py")).toContain(
      "model=openai_realtime_input_transcription_model(session.stt_model),",
    );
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
