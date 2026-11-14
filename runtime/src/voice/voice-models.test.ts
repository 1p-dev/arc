/**
 * The installation's voice models (agents.defaults.voiceModels): read between
 * an agent's own pin and the catalogue's default, a superseded id on its
 * successor, one the provider no longer offers on the catalogue's default, and
 * a live transcription pick that does not stream refused at write time. On the
 * fixture catalogue's voice provider (player-one-fixture-am).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installFixtureCatalogue } from "../../test/helpers/models.js";
import { VOICE_TUNNEL_CAPABILITY_TEXT_TO_DIALOGUE } from "../canon/voice-speech-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { VoiceModelsConfig } from "../config/types.agent-defaults.js";
import {
  defaultVoiceModelFor,
  liveCallSpeechForVoiceBot,
  liveCallSpeechModel,
  liveTranscriptionRefusals,
  offeredVoiceModel,
} from "./voice-models.js";
import { installFixtureVoiceProviderAs } from "./voice-models.test-support.js";

const VOICE = "player-one-fixture-am";

function cfg(voiceModels: VoiceModelsConfig): PlayerOneConfig {
  return { agents: { defaults: { voiceModels } } };
}

let restore: (() => void) | undefined;
beforeEach(() => {
  restore = installFixtureCatalogue();
});
afterEach(() => {
  restore?.();
});

describe("defaultVoiceModelFor", () => {
  it("is the catalogue's default for each purpose when nothing is set", () => {
    expect(defaultVoiceModelFor({}, "speech", VOICE)).toBe("am-speech-fast");
    expect(defaultVoiceModelFor({}, "narration", VOICE)).toBe("am-speech-story");
    expect(defaultVoiceModelFor({}, "realtimeTranscription", VOICE)).toBe("am-transcribe-live");
    expect(defaultVoiceModelFor({}, "realtimeVoice", VOICE)).toBe("am-realtime");
  });

  it("is the installation's pick for the provider when it names a model the provider offers", () => {
    expect(defaultVoiceModelFor(cfg({ speech: { [VOICE]: "am-speech-alt" } }), "speech", VOICE)).toBe("am-speech-alt");
    expect(
      defaultVoiceModelFor(
        cfg({ realtimeTranscription: { [VOICE]: "am-transcribe-stream" } }),
        "realtimeTranscription",
        VOICE,
      ),
    ).toBe("am-transcribe-stream");
    // Another provider's pick is not this provider's.
    expect(defaultVoiceModelFor(cfg({ speech: { other: "am-speech-alt" } }), "speech", VOICE)).toBe("am-speech-fast");
  });

  it("runs a superseded pick on its successor, for every purpose", () => {
    const superseded = cfg({
      speech: { [VOICE]: "am-speech-old" },
      narration: { [VOICE]: "am-speech-old" },
      realtimeTranscription: { [VOICE]: "am-transcribe-stream-old" },
      realtimeVoice: { [VOICE]: "am-realtime-old" },
    });
    expect(defaultVoiceModelFor(superseded, "speech", VOICE)).toBe("am-speech-alt");
    expect(defaultVoiceModelFor(superseded, "narration", VOICE)).toBe("am-speech-alt");
    expect(defaultVoiceModelFor(superseded, "realtimeTranscription", VOICE)).toBe("am-transcribe-stream");
    expect(defaultVoiceModelFor(superseded, "realtimeVoice", VOICE)).toBe("am-realtime-next");
  });

  it("falls to the catalogue's default when the provider no longer offers the pick for the purpose", () => {
    expect(defaultVoiceModelFor(cfg({ speech: { [VOICE]: "am-speech-gone" } }), "speech", VOICE)).toBe(
      "am-speech-fast",
    );
    // A file-only model cannot listen to a live call.
    expect(
      defaultVoiceModelFor(
        cfg({ realtimeTranscription: { [VOICE]: "am-transcribe-file" } }),
        "realtimeTranscription",
        VOICE,
      ),
    ).toBe("am-transcribe-live");
    expect(offeredVoiceModel("realtimeTranscription", VOICE, "am-transcribe-file")).toBeUndefined();
  });
});

describe("liveTranscriptionRefusals", () => {
  it("refuses a changed live transcription pick that does not stream, naming the setting and what streams", () => {
    const [refusal, ...rest] = liveTranscriptionRefusals(
      {},
      cfg({ realtimeTranscription: { [VOICE]: "am-transcribe-file" } }),
    );
    expect(rest).toEqual([]);
    expect(refusal).toContain(`agents.defaults.voiceModels.realtimeTranscription.${VOICE}`);
    expect(refusal).toContain("am-transcribe-live");
  });

  it("accepts a pick that streams, a superseded one whose successor streams, and an unchanged pick", () => {
    expect(liveTranscriptionRefusals({}, cfg({ realtimeTranscription: { [VOICE]: "am-transcribe-stream" } }))).toEqual(
      [],
    );
    expect(
      liveTranscriptionRefusals({}, cfg({ realtimeTranscription: { [VOICE]: "am-transcribe-stream-old" } })),
    ).toEqual([]);
    // A pick already saved is left alone, so a catalogue change never blocks another write.
    const saved = cfg({ realtimeTranscription: { [VOICE]: "am-transcribe-file" } });
    expect(liveTranscriptionRefusals(saved, saved)).toEqual([]);
  });
});

describe("liveCallSpeechModel", () => {
  // ElevenLabs' live calls stream over its Text to Speech socket, and its Text
  // to Dialogue one on a voice-bot that announced it, so the fixture's socket
  // rows are served as ElevenLabs' (player-one-fixture-l21).
  const LIVE = "elevenlabs";
  const TTS = "text-to-speech";
  const dialogue = (capability: string) => capability === VOICE_TUNNEL_CAPABILITY_TEXT_TO_DIALOGUE;
  let restoreVoice: (() => void) | undefined;
  beforeEach(() => {
    restoreVoice = installFixtureVoiceProviderAs(LIVE, "player-one-fixture-l21");
  });
  afterEach(() => {
    restoreVoice?.();
  });

  it("keeps a row the live socket serves, and one that does not say, as the catalogue's current id", () => {
    expect(liveCallSpeechModel({}, LIVE, undefined)).toEqual({ model: "l21-speech-socket", socket: TTS });
    expect(liveCallSpeechModel({}, LIVE, "l21-speech-unstated")).toEqual({ model: "l21-speech-unstated", socket: TTS });
    expect(liveCallSpeechModel({}, LIVE, " L21-Speech-Unstated ")).toEqual({
      model: "l21-speech-unstated",
      socket: TTS,
    });
    // An id the catalogue does not know is sent as written, as before.
    expect(liveCallSpeechModel({}, LIVE, "not-a-speech-model")).toEqual({ model: "not-a-speech-model" });
  });

  it("replaces a row the socket does not serve, named or reached through a supersession, with the default", () => {
    const replaced = { model: "l21-speech-socket", unfit: "l21-speech-dialogue", socket: TTS };
    expect(liveCallSpeechModel({}, LIVE, "l21-speech-dialogue")).toEqual(replaced);
    expect(liveCallSpeechModel({}, LIVE, "l21-speech-old")).toEqual(replaced);
    // Served on no socket at all.
    expect(liveCallSpeechModel({}, LIVE, "l21-speech-plain")).toEqual({
      model: "l21-speech-socket",
      unfit: "l21-speech-plain",
      socket: TTS,
    });
  });

  it("replaces it with the installation's pick first, and replaces an installation pick the socket does not serve", () => {
    expect(
      liveCallSpeechModel(cfg({ speech: { [LIVE]: "l21-speech-unstated" } }), LIVE, "l21-speech-dialogue"),
    ).toEqual({ model: "l21-speech-unstated", unfit: "l21-speech-dialogue", socket: TTS });
    expect(liveCallSpeechModel(cfg({ speech: { [LIVE]: "l21-speech-dialogue-fast" } }), LIVE, undefined)).toEqual({
      model: "l21-speech-socket",
      unfit: "l21-speech-dialogue-fast",
      socket: TTS,
    });
  });

  it("keeps a Text to Dialogue row for a voice-bot that speaks that socket, and names the socket", () => {
    // Eleven v4 and v4 Turbo on a voice-bot with the dialogue service.
    expect(liveCallSpeechModel({}, LIVE, "l21-speech-dialogue", dialogue)).toEqual({
      model: "l21-speech-dialogue",
      socket: "text-to-dialogue",
    });
    expect(
      liveCallSpeechModel(cfg({ speech: { [LIVE]: "l21-speech-dialogue-fast" } }), LIVE, undefined, dialogue),
    ).toEqual({
      model: "l21-speech-dialogue-fast",
      socket: "text-to-dialogue",
    });
    // A row served on Text to Speech still streams there, and one served on no socket is still replaced.
    expect(liveCallSpeechModel({}, LIVE, undefined, dialogue)).toEqual({ model: "l21-speech-socket", socket: TTS });
    expect(liveCallSpeechModel({}, LIVE, "l21-speech-plain", dialogue)).toEqual({
      model: "l21-speech-socket",
      unfit: "l21-speech-plain",
      socket: TTS,
    });
  });

  it("re-speaks a call prepared for a socket the voice-bot connected now does not speak, and no other", () => {
    const dialogueCall = { ttsProvider: LIVE, ttsModel: "l21-speech-dialogue", ttsSocket: "text-to-dialogue" as const };
    expect(liveCallSpeechForVoiceBot({}, dialogueCall, dialogue)).toBeUndefined();
    expect(liveCallSpeechForVoiceBot({}, dialogueCall, () => false)).toEqual({
      ttsModel: "l21-speech-socket",
      ttsSocket: TTS,
    });
    const ttsCall = { ttsProvider: LIVE, ttsModel: "l21-speech-socket", ttsSocket: TTS } as const;
    expect(liveCallSpeechForVoiceBot({}, ttsCall, () => false)).toBeUndefined();
    expect(
      liveCallSpeechForVoiceBot({}, { ttsProvider: "openai", ttsModel: "any-model" }, () => false),
    ).toBeUndefined();
  });

  it("leaves a provider whose calls no socket bounds as it was", () => {
    restoreVoice?.();
    restoreVoice = installFixtureVoiceProviderAs("openai", "player-one-fixture-l21");
    expect(liveCallSpeechModel({}, "openai", "l21-speech-dialogue")).toEqual({ model: "l21-speech-dialogue" });
    expect(liveCallSpeechModel({}, "openai", "l21-speech-dialogue", dialogue)).toEqual({
      model: "l21-speech-dialogue",
    });
  });
});
