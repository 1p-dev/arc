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
import { chainedCallCues } from "../voice/connection-cues.js";
import { fastVoiceCues } from "../voice/fast-voice-opening.js";
import { FAST_VOICE_SET_LANGUAGE_TOOL } from "../voice/fast-voice-tool-specs.js";
import {
  FAST_VOICE_PROVIDER,
  HOUSE_SPEECH_VOICES,
  isNarrationModelAlias,
  LIVE_CALL_SPEECH_SOCKET,
  liveCallSocketFor,
  NARRATION_MODEL_ALIAS,
  realtimeVoiceDetailsFor,
  realtimeVoicesFor,
  speaksOnLiveCalls,
  speechVoiceSettingsToSend,
  VOICE_TUNNEL_CAPABILITY_FAST_VOICE_CONTEXT,
  VOICE_TUNNEL_CAPABILITY_FAST_VOICE_END_CALL,
  VOICE_TUNNEL_CAPABILITY_FAST_VOICE_LANGUAGE,
  VOICE_TUNNEL_CAPABILITY_FAST_VOICE_TOOLS,
  VOICE_TUNNEL_CAPABILITY_REALTIME_XAI,
  VOICE_TUNNEL_CAPABILITY_VOICE_RESUME,
  VOICE_CALL_PROVIDERS,
  VOICE_TUNNEL_CAPABILITY_TEXT_TO_DIALOGUE,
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
    for (const provider of VOICE_CALL_PROVIDERS) {
      expect(reply(provider).id, provider).toBeTruthy();
      expect(speaksOnLiveCalls(provider, reply(provider).row), provider).toBe(true);
    }
    expect(speaksOnLiveCalls("elevenlabs", narration("elevenlabs").row)).toBe(false);
  });

  it("gives each voice provider a live transcription model that streams", () => {
    for (const provider of VOICE_CALL_PROVIDERS) {
      expect(liveTranscription(provider).row.realtime, provider).toBe(true);
    }
  });

  it("names a provider's live-call voices from its realtime row, and none where voices are the account's", () => {
    expect(realtimeVoicesFor("openai")).toEqual(realtimeModel("openai").row.voices);
    expect(realtimeVoicesFor("elevenlabs")).toBeUndefined();
  });

  it("offers an xAI call only voices its speech model speaks: a call speaks them on Grok TTS, never on its realtime model", () => {
    const voices = realtimeVoicesFor("xai") ?? [];
    expect(voices.length).toBeGreaterThan(0);
    const speaks = reply("xai").row.voices ?? [];
    expect(voices.filter((voice) => !speaks.includes(voice))).toEqual([]);
  });

  it("reads the narration alias whatever its case or padding, and nothing else", () => {
    expect(isNarrationModelAlias(NARRATION_MODEL_ALIAS)).toBe(true);
    expect(isNarrationModelAlias(" Narration ")).toBe(true);
    expect(isNarrationModelAlias(narration("elevenlabs").id)).toBe(false);
    expect(isNarrationModelAlias("")).toBe(false);
    expect(isNarrationModelAlias(undefined)).toBe(false);
  });
});

describe("the providers a live call is built on", () => {
  const voiceBot = (file: string) => read("services", "voice-bot", "src", "voice_bot", file);
  // The providers a voice-bot function builds: its `if provider == "<id>":` branches.
  const builds = (source: string, fn: string) => {
    const body = source.slice(source.indexOf(`def ${fn}(`));
    const end = body.indexOf("\ndef ", 1);
    return [...(end < 0 ? body : body.slice(0, end)).matchAll(/^ {4}if provider == "([a-z0-9-]+)":$/gm)]
      .map((match) => match[1])
      .toSorted();
  };

  it("are the ones the voice-bot listens and speaks with, and the ones its session check takes", () => {
    // An older voice-bot refuses a provider it cannot build before the call starts ("not supported"), so a
    // provider joins this list in the same commit as the voice-bot's service for it.
    const providers = voiceBot("providers.py");
    const expected = [...VOICE_CALL_PROVIDERS].toSorted();
    expect(builds(providers, "build_stt_service")).toEqual(expected);
    expect(builds(providers, "build_tts_service")).toEqual(expected);
    const supported = voiceBot("failures.py").match(/^_SUPPORTED_PROVIDERS = frozenset\(\{([^}]*)\}\)$/m)?.[1];
    expect(
      supported
        ?.split(",")
        .map((item) => item.trim().replace(/^"|"$/g, ""))
        .toSorted(),
    ).toEqual(expected);
  });

  it("runs Fast voice on one of them, whose realtime model a call runs on", () => {
    expect(VOICE_CALL_PROVIDERS).toContain(FAST_VOICE_PROVIDER);
    expect(realtimeModel(FAST_VOICE_PROVIDER).id).toBeTruthy();
  });
});

describe("the socket a live call speaks over", () => {
  const elevenlabs = () => realCatalogue.kindRows("speech", "elevenlabs");
  const dialogue = (capability: string) => capability === VOICE_TUNNEL_CAPABILITY_TEXT_TO_DIALOGUE;

  it("names ElevenLabs' two sockets, Text to Dialogue only for a voice-bot that announced it", () => {
    expect(LIVE_CALL_SPEECH_SOCKET.elevenlabs).toEqual([
      { socket: "text-to-speech" },
      { socket: "text-to-dialogue", capability: VOICE_TUNNEL_CAPABILITY_TEXT_TO_DIALOGUE },
    ]);
  });

  it("takes a row a socket the voice-bot speaks serves, or one that does not say, or any where no socket bounds the call", () => {
    expect(speaksOnLiveCalls("elevenlabs", { sockets: ["text-to-speech"] })).toBe(true);
    expect(speaksOnLiveCalls(" ElevenLabs ", { sockets: ["text-to-dialogue"] })).toBe(false);
    expect(speaksOnLiveCalls("elevenlabs", { sockets: [] })).toBe(false);
    // Unknown is sent as before.
    expect(speaksOnLiveCalls("elevenlabs", {})).toBe(true);
    // OpenAI's live replies go over its Realtime API with the voice-bot's own model: no socket bounds them.
    expect(speaksOnLiveCalls("openai", { sockets: [] })).toBe(true);
    expect(speaksOnLiveCalls("constructor", { sockets: [] })).toBe(true);
    // Another capability opens nothing.
    expect(speaksOnLiveCalls("elevenlabs", { sockets: ["text-to-dialogue"] }, () => false)).toBe(false);
    expect(speaksOnLiveCalls("elevenlabs", { sockets: ["text-to-dialogue"] }, (c) => c === "preparation-ack-v1")).toBe(
      false,
    );
  });

  it("streams a row over the first socket the voice-bot speaks that serves it", () => {
    expect(liveCallSocketFor("elevenlabs", { sockets: ["text-to-speech"] }, dialogue)).toBe("text-to-speech");
    expect(liveCallSocketFor("elevenlabs", { sockets: ["text-to-dialogue"] }, dialogue)).toBe("text-to-dialogue");
    expect(liveCallSocketFor("elevenlabs", { sockets: ["text-to-dialogue", "text-to-speech"] }, dialogue)).toBe(
      "text-to-speech",
    );
    expect(liveCallSocketFor("elevenlabs", {}, dialogue)).toBe("text-to-speech");
    expect(liveCallSocketFor("elevenlabs", { sockets: ["text-to-dialogue"] })).toBeNull();
    expect(liveCallSocketFor("elevenlabs", { sockets: [] }, dialogue)).toBeNull();
    expect(liveCallSocketFor("openai", { sockets: [] }, dialogue)).toBeUndefined();
  });

  it("knows every ElevenLabs speech row's sockets; Eleven v4 and v4 Turbo reach calls only on a voice-bot that speaks Text to Dialogue", () => {
    expect(
      elevenlabs().every((row) => Array.isArray(row.row.sockets)),
      "every row states its sockets",
    ).toBe(true);
    const live = elevenlabs().filter((row) => speaksOnLiveCalls("elevenlabs", row.row));
    expect(live.map((row) => row.id)).toContain(reply("elevenlabs").id);
    const dialogueOnly = elevenlabs().filter((row) => !speaksOnLiveCalls("elevenlabs", row.row));
    expect(dialogueOnly.length).toBeGreaterThan(0);
    for (const row of dialogueOnly) {
      expect(liveCallSocketFor("elevenlabs", row.row, dialogue), row.id).toBe("text-to-dialogue");
    }
    expect(elevenlabs().every((row) => speaksOnLiveCalls("elevenlabs", row.row, dialogue))).toBe(true);
  });

  it("is the sockets the voice-bot's ElevenLabs speech services open, and the capability its tunnel announces", () => {
    // pipecat's ElevenLabsTTSService opens /v1/text-to-speech/{voice}/multi-stream-input,
    // the Text to Speech socket, and the voice-bot's own dialogue service the
    // Text to Dialogue one, for a session the runtime names it in. When the
    // voice-bot moves, LIVE_CALL_SPEECH_SOCKET moves with it.
    const voiceBot = (...file: string[]) => read("services", "voice-bot", "src", "voice_bot", ...file);
    const source = voiceBot("providers.py");
    expect(source).toContain("class GuardedElevenLabsTTSService(ElevenLabsTTSService):");
    const build = source.slice(source.indexOf("def build_tts_service("));
    const elevenlabsBuild = build.slice(0, build.indexOf('if provider == "openai"'));
    expect(elevenlabsBuild).toContain(
      "if session.tts_socket == TEXT_TO_DIALOGUE_SOCKET:\n            return _build_dialogue_tts_service(session, config)",
    );
    expect(elevenlabsBuild).toContain("return GuardedElevenLabsTTSService(");
    expect(source).not.toMatch(/ElevenLabsHttpTTSService/);
    expect(voiceBot("elevenlabs_dialogue.py")).toContain(
      "class GuardedElevenLabsDialogueTTSService(GuardedElevenLabsTTSService):",
    );
    expect(voiceBot("elevenlabs_dialogue.py")).toContain("/v1/text-to-dialogue/multi-stream-input?");
    // The session's socket and the tunnel's capability, spelled as the runtime spells them.
    const wire = voiceBot("wire.py");
    expect(wire).toContain(`TEXT_TO_DIALOGUE_SOCKET = "${LIVE_CALL_SPEECH_SOCKET.elevenlabs[1]?.socket}"`);
    expect(wire).toContain(`CAPABILITY_TEXT_TO_DIALOGUE = "${VOICE_TUNNEL_CAPABILITY_TEXT_TO_DIALOGUE}"`);
    expect(wire).toMatch(/^TUNNEL_CAPABILITIES = \([^)]*CAPABILITY_TEXT_TO_DIALOGUE[^)]*\)$/m);
    expect(voiceBot("tunnel", "endpoint.py")).toContain('"capabilities": list(TUNNEL_CAPABILITIES),');
  });

  it("is the capability the voice-bot announces when it runs a Fast voice call's tools", () => {
    // The runtime offers a Fast voice call its tools only to a voice-bot that
    // announces this (voice/fast-voice-tools.ts), and the voice-bot runs each
    // over control.tool (voice_bot/fast_voice_tools.py).
    const voiceBot = (...file: string[]) => read("services", "voice-bot", "src", "voice_bot", ...file);
    const wire = voiceBot("wire.py");
    expect(wire).toContain(`CAPABILITY_FAST_VOICE_TOOLS = "${VOICE_TUNNEL_CAPABILITY_FAST_VOICE_TOOLS}"`);
    expect(wire).toMatch(/^TUNNEL_CAPABILITIES = \([^)]*CAPABILITY_FAST_VOICE_TOOLS[^)]*\)$/m);
    expect(voiceBot("control", "player_one.py")).toContain('_tunnel_request(session, "tool", payload');
  });

  it("is the capability the voice-bot announces when it speaks the opening and replays the chat", () => {
    // The runtime sends a Fast voice call its opening and the chat's recent part
    // only to a voice-bot that announces this (voice/realtime-mode.ts), which
    // speaks the one (bot.py startup_cues) and replays the other (providers.py).
    const voiceBot = (...file: string[]) => read("services", "voice-bot", "src", "voice_bot", ...file);
    const wire = voiceBot("wire.py");
    expect(wire).toContain(`CAPABILITY_FAST_VOICE_CONTEXT = "${VOICE_TUNNEL_CAPABILITY_FAST_VOICE_CONTEXT}"`);
    expect(wire).toMatch(/^TUNNEL_CAPABILITIES = \([^)]*CAPABILITY_FAST_VOICE_CONTEXT[^)]*\)$/m);
    expect(voiceBot("bot.py")).toContain("session.realtime_opening");
    // The lines to say in the call's language (connection-cues.ts), read before the English opening, on a chained
    // call as on a Fast voice call; the name a runtime built from main between the realtime cues and these sends is
    // still read. A runtime that predates them gets the voice-bot's own English, the same as the runtime's.
    expect(voiceBot("bot.py")).toContain("session.connection_cues");
    expect(voiceBot("models.py")).toContain('_pick(data, "connection_cues", "connectionCues")');
    expect(voiceBot("models.py")).toContain('_pick(data, "realtime_cues", "realtimeCues")');
    expect(voiceBot("bot.py")).toContain(`FAST_VOICE_LISTENING_CUE = "${fastVoiceCues("Ada", true, "en")[1]}"`);
    const [connecting, listening] = chainedCallCues("en");
    expect(voiceBot("bot.py")).toContain(`STARTUP_CUES = (\n    "${connecting}",\n    "${listening}",\n)`);
    expect(voiceBot("providers.py")).toContain("chat_context=session.realtime_context");
  });

  it("is the capability the voice-bot announces when it runs end_call itself", () => {
    const voiceBot = (...file: string[]) => read("services", "voice-bot", "src", "voice_bot", ...file);
    const wire = voiceBot("wire.py");
    expect(wire).toContain(`CAPABILITY_FAST_VOICE_END_CALL = "${VOICE_TUNNEL_CAPABILITY_FAST_VOICE_END_CALL}"`);
    expect(wire).toMatch(/^TUNNEL_CAPABILITIES = \([^)]*CAPABILITY_FAST_VOICE_END_CALL[^)]*\)$/m);
    expect(voiceBot("fast_voice_tools.py")).toContain('END_CALL = "end_call"');
  });

  it("is the capability the voice-bot announces when it runs set_language itself, on the argument the runtime declares", () => {
    const voiceBot = (...file: string[]) => read("services", "voice-bot", "src", "voice_bot", ...file);
    const wire = voiceBot("wire.py");
    expect(wire).toContain(`CAPABILITY_FAST_VOICE_LANGUAGE = "${VOICE_TUNNEL_CAPABILITY_FAST_VOICE_LANGUAGE}"`);
    expect(wire).toMatch(/^TUNNEL_CAPABILITIES = \([^)]*CAPABILITY_FAST_VOICE_LANGUAGE[^)]*\)$/m);
    const tools = voiceBot("fast_voice_tools.py");
    expect(tools).toContain(`SET_LANGUAGE = "${FAST_VOICE_SET_LANGUAGE_TOOL.name}"`);
    expect(FAST_VOICE_SET_LANGUAGE_TOOL.parameters.required).toEqual(["language"]);
    expect(tools).toContain('SET_LANGUAGE_ARGUMENT = "language"');
  });

  it("is the capability the voice-bot announces when it runs a realtime call on xAI", () => {
    const voiceBot = (...file: string[]) => read("services", "voice-bot", "src", "voice_bot", ...file);
    const wire = voiceBot("wire.py");
    expect(wire).toContain(`CAPABILITY_REALTIME_XAI = "${VOICE_TUNNEL_CAPABILITY_REALTIME_XAI}"`);
    expect(wire).toMatch(/^TUNNEL_CAPABILITIES = \([^)]*CAPABILITY_REALTIME_XAI[^)]*\)$/m);
  });

  it("is the capability the voice-bot announces when it asks for a cut-off reply's rest itself and speaks it", () => {
    const voiceBot = (...file: string[]) => read("services", "voice-bot", "src", "voice_bot", ...file);
    const wire = voiceBot("wire.py");
    expect(wire).toContain(`CAPABILITY_VOICE_RESUME = "${VOICE_TUNNEL_CAPABILITY_VOICE_RESUME}"`);
    expect(wire).toMatch(/^TUNNEL_CAPABILITIES = \([^)]*CAPABILITY_VOICE_RESUME[^)]*\)$/m);
    // The headers its resume request carries are the ones the endpoint reads (voice/voice-resume.ts).
    expect(wire).toContain('VOICE_RESUME_HEADER = "x-player-one-voice-resume"');
    expect(wire).toContain('VOICE_RESUME_HEARD_HEADER = "x-player-one-voice-resume-heard"');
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
    ["runtime/src/voice/resolver/realtime.ts"],
    ["runtime/src/voice/resolver/call.ts"],
    ["runtime/src/voice/resolver/audio-say.ts"],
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

  it("the voice-bot's speech_models holds the catalogue's defaults, by purpose, and is its only home for them", () => {
    // voice_bot/speech_models.py is the one module in the voice-bot that spells
    // a model id (its own test_speech_models.py pins that). Here each value is
    // pinned to the model catalogue by what it is for.
    const source = read("services", "voice-bot", "src", "voice_bot", "speech_models.py");
    const constant = (name: string) => source.match(new RegExp(`^${name} = "([^"]+)"$`, "m"))?.[1];
    expect(constant("ELEVENLABS_STT")).toBe(liveTranscription("elevenlabs").id);
    expect(constant("ELEVENLABS_REPLY_TTS")).toBe(reply("elevenlabs").id);
    expect(constant("OPENAI_STT")).toBe(liveTranscription("openai").id);
    // The unified realtime path (Fast voice) transcribes the caller with the
    // live transcription model too, falling back to it for any other id (#12):
    // no constant of its own, so it cannot stay behind on an id OpenAI removes.
    expect(constant("OPENAI_REALTIME_INPUT_TRANSCRIPTION")).toBeUndefined();
    const fastVoiceFallback = source.match(
      /^def openai_realtime_input_transcription_model\([^)]*\)[^\n]*\n(?:(?!^def )[\s\S])*?^ {4}return requested if requested in OPENAI_STT_SERVER_VAD else ([A-Z_]+)$/m,
    )?.[1];
    expect(fastVoiceFallback).toBeDefined();
    expect(constant(fastVoiceFallback ?? "")).toBe(liveTranscription("openai").id);
    expect(read("services", "voice-bot", "src", "voice_bot", "providers.py")).toContain(
      "model=openai_realtime_input_transcription_model(session.stt_model),",
    );
    expect(constant("OPENAI_REALTIME")).toBe(realtimeModel("openai").id);
    // What speaks OpenAI's replies on a call is a Realtime row, and each voice it speaks in place of one is that row's.
    const replyRow = realCatalogue
      .kindRows("realtime", "openai")
      .find((row) => row.id === constant("OPENAI_REPLY_TTS"));
    const replaced = source.match(/^OPENAI_REPLACED_VOICES = \{([^}]*)\}$/m)?.[1] ?? "";
    const pairs = [...replaced.matchAll(/"([a-z]+)": "([a-z]+)"/g)].map((pair) => [pair[1], pair[2]]);
    const speaks = replyRow?.row.voices ?? [];
    const ended = (reply("openai").row.voices ?? []).filter((voice) => !speaks.includes(voice));
    expect(pairs.map(([voice]) => voice)).toEqual(expect.arrayContaining(ended));
    expect(speaks).toEqual(expect.arrayContaining(pairs.map(([, voice]) => voice)));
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
