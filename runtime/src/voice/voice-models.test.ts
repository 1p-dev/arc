/**
 * The installation's voice models (agents.defaults.voiceModels): read between
 * an agent's own pin and the catalogue's default, a superseded id on its
 * successor, one the provider no longer offers on the catalogue's default, and
 * a live transcription pick that does not stream refused at write time. On the
 * fixture catalogue's voice provider (easy-fixture-am).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installFixtureCatalogue } from "../../test/helpers/models.js";
import type { EasyConfig } from "../config/config.js";
import type { VoiceModelsConfig } from "../config/types.agent-defaults.js";
import { defaultVoiceModelFor, liveTranscriptionRefusals, offeredVoiceModel } from "./voice-models.js";

const VOICE = "easy-fixture-am";

function cfg(voiceModels: VoiceModelsConfig): EasyConfig {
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
