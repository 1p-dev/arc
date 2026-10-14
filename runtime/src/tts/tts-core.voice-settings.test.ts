/**
 * The ElevenLabs request messaging-channel speech sends (elevenLabsTTS): its
 * `voice_settings` hold only the settings the model's catalogue row lists in
 * `voiceSettings`, and every setting where the row lists none, byte for byte
 * the body this request sent before rows could say. On the fixture's socket and
 * settings rows served as ElevenLabs' (player-one-fixture-l21), and on the real
 * catalogue's current ElevenLabs rows by what they list.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import { installFixtureVoiceProviderAs } from "../voice/voice-models.test-support.js";
import { elevenLabsTTS } from "./tts-core.js";

const VOICE_ID = "pMsXgVXv3BLzUgSXRplE";
const SETTINGS = { stability: 0.5, similarityBoost: 0.75, style: 0, useSpeakerBoost: true, speed: 1 };

function stubFetch() {
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(Buffer.alloc(16, 1)));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

async function sentBody(modelId: string): Promise<string> {
  const fetchMock = stubFetch();
  await elevenLabsTTS({
    text: "hello",
    apiKey: "test-key",
    baseUrl: "https://api.elevenlabs.io",
    voiceId: VOICE_ID,
    modelId,
    outputFormat: "mp3_44100_128",
    voiceSettings: SETTINGS,
    timeoutMs: 5_000,
  });
  return textFromUnknown(fetchMock.mock.calls[0]?.[1]?.body);
}

/** The body this request sent before rows could list their settings: every setting, in this order. */
function bodyBefore(modelId: string): string {
  return JSON.stringify({
    text: "hello",
    model_id: modelId,
    voice_settings: {
      stability: SETTINGS.stability,
      similarity_boost: SETTINGS.similarityBoost,
      style: SETTINGS.style,
      use_speaker_boost: SETTINGS.useSpeakerBoost,
      speed: SETTINGS.speed,
    },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("elevenLabsTTS on rows that say which settings they take", () => {
  let restore: (() => void) | undefined;
  beforeEach(() => {
    restore = installFixtureVoiceProviderAs("elevenlabs", "player-one-fixture-l21");
  });
  afterEach(() => {
    restore?.();
  });

  it("sends every setting, as before, where the row lists none", async () => {
    for (const model of ["l21-speech-socket", "l21-speech-unstated"]) {
      expect(await sentBody(model), model).toBe(bodyBefore(model));
    }
    // A model the catalogue does not know is sent as written, with every setting.
    expect(await sentBody("not-a-speech-model")).toBe(bodyBefore("not-a-speech-model"));
  });

  it("sends only the settings the row lists, for its own id and for an id it supersedes", async () => {
    const expected = JSON.stringify({
      text: "hello",
      model_id: "l21-speech-dialogue",
      voice_settings: { stability: 0.5, similarity_boost: 0.75 },
    });
    expect(await sentBody("l21-speech-dialogue")).toBe(expected);
    expect(await sentBody("l21-speech-old")).toBe(expected);
    // A row that takes none is sent none.
    expect(JSON.parse(await sentBody("l21-speech-plain")).voice_settings).toEqual({});
  });
});

describe("elevenLabsTTS on the real catalogue's ElevenLabs rows", () => {
  it("sends today's rows exactly the body they were sent before, and a row that lists its settings only those", async () => {
    const rows = realCatalogue.kindRows("speech", "elevenlabs");
    const unlisted = rows.filter((row) => !row.row.voiceSettings);
    expect(unlisted.map((row) => row.id)).toContain(realCatalogue.kindDefault("speech", "elevenlabs", "speech").id);
    for (const row of unlisted) {
      expect(await sentBody(row.id), row.id).toBe(bodyBefore(row.id));
    }
    const listed = rows.filter((row) => row.row.voiceSettings);
    expect(listed.length).toBeGreaterThan(0);
    for (const row of listed) {
      const settings = JSON.parse(await sentBody(row.id)).voice_settings as Record<string, unknown>;
      expect(Object.keys(settings).toSorted(), row.id).toEqual([...(row.row.voiceSettings ?? [])].toSorted());
    }
  });
});
