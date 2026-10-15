/**
 * Who transcribes a voice recording from the web chat: the operator's choice in
 * the audio models first; else the first connected provider with a catalogue
 * transcription default and a transcriber here, in the operator's provider
 * order; else nobody. On the fixture catalogue, with fake providers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installFixtureCatalogue } from "../../test/helpers/models.js";
import type { PlayerOneConfig } from "../config/config.js";
import {
  isExhaustedAccountFailure,
  RECORDING_TRANSCRIBER_REFUSAL,
  type RecordingTranscriber,
  type RecordingTranscriberDeps,
  resolveRecordingTranscriber,
  resolveRecordingTranscribers,
  transcribeWithRecordingChain,
} from "./recording-transcriber.js";
import type { MediaUnderstandingProvider } from "./types.js";

// Two fixture providers with a file transcription default.
const FIRST = "player-one-fixture-am";
const SECOND = "player-one-fixture-l6";

function transcriber(id: string): MediaUnderstandingProvider {
  return { id, transcribeAudio: async () => ({ text: "" }) } as unknown as MediaUnderstandingProvider;
}

function deps(overrides: Partial<RecordingTranscriberDeps> = {}): RecordingTranscriberDeps {
  return {
    mediaProviders: () => [transcriber(FIRST), transcriber(SECOND)],
    managedProviders: () => [],
    connectedProviders: () => [FIRST, SECOND],
    providerOrder: () => [],
    ...overrides,
  };
}

let restore: (() => void) | undefined;
beforeEach(() => {
  restore = installFixtureCatalogue();
});
afterEach(() => {
  restore?.();
});

describe("resolveRecordingTranscriber", () => {
  it("takes the provider and model the audio models name first", () => {
    const cfg = {
      tools: { media: { audio: { models: [{ provider: SECOND, model: "transcribe-file" }] } } },
    } as PlayerOneConfig;
    expect(resolveRecordingTranscriber(cfg, deps())).toEqual({ provider: SECOND, model: "transcribe-file" });
  });

  it("skips a CLI entry and takes the first provider entry, with no model when it names none", () => {
    const cfg = {
      tools: { media: { audio: { models: [{ type: "cli", command: "transcribe" }, { provider: FIRST }] } } },
    } as PlayerOneConfig;
    expect(resolveRecordingTranscriber(cfg, deps())).toEqual({ provider: FIRST });
  });

  it("with nothing configured, takes the connected provider the operator's order puts first", () => {
    expect(resolveRecordingTranscriber({}, deps({ providerOrder: () => [SECOND, FIRST] }))).toEqual({
      provider: SECOND,
    });
    expect(resolveRecordingTranscriber({}, deps({ providerOrder: () => [FIRST] }))).toEqual({ provider: FIRST });
  });

  it("falls back to the order the providers are connected when the operator's order names none", () => {
    expect(resolveRecordingTranscriber({}, deps({ connectedProviders: () => [SECOND, FIRST] }))).toEqual({
      provider: SECOND,
    });
  });

  it("an installation on the platform's managed key alone transcribes with it, as it always has", () => {
    // The managed key is not an operator connection, so nothing is connected.
    const managedOnly = deps({ managedProviders: () => [SECOND], connectedProviders: () => [] });
    expect(resolveRecordingTranscriber({}, managedOnly)).toEqual({ provider: SECOND });
  });

  it("skips a choice naming a provider with no key, and takes the platform's transcriber (local-ai #2)", () => {
    // Before v0.3.259 the platform's Groq key was stored as a `groq` account
    // and the Files list wrote `groq` as the choice. The upgrade moved the key
    // to Player One Provider; the stale choice then named a provider with no key,
    // and every voice note failed on it instead of falling through.
    const cfg = { tools: { media: { audio: { models: [{ provider: FIRST, model: "stale" }] } } } } as PlayerOneConfig;
    const staleChoice = deps({ managedProviders: () => [SECOND], connectedProviders: () => [] });
    expect(resolveRecordingTranscribers(cfg, staleChoice)).toEqual([{ provider: SECOND }]);
  });

  it("honours a choice naming the platform's own transcriber, with its model", () => {
    const cfg = { tools: { media: { audio: { models: [{ provider: SECOND, model: "fast" }] } } } } as PlayerOneConfig;
    const platformChosen = deps({ managedProviders: () => [SECOND], connectedProviders: () => [] });
    expect(resolveRecordingTranscriber(cfg, platformChosen)).toEqual({ provider: SECOND, model: "fast" });
  });

  it("keeps the managed provider when the operator also connected one that transcribes, until the operator picks", () => {
    const alsoConnected = deps({
      managedProviders: () => [SECOND],
      connectedProviders: () => [FIRST],
      providerOrder: () => [FIRST],
    });
    expect(resolveRecordingTranscriber({}, alsoConnected)).toEqual({ provider: SECOND });
    const picked = { tools: { media: { audio: { models: [{ provider: FIRST }] } } } } as PlayerOneConfig;
    expect(resolveRecordingTranscriber(picked, alsoConnected)).toEqual({ provider: FIRST });
  });

  it("takes the only connected provider that transcribes", () => {
    expect(resolveRecordingTranscriber({}, deps({ connectedProviders: () => [SECOND] }))).toEqual({
      provider: SECOND,
    });
  });

  it("never picks a provider with a transcription default but no transcriber here", () => {
    const onlySecondTranscribes = deps({
      mediaProviders: () => [transcriber(SECOND)],
      providerOrder: () => [FIRST, SECOND],
    });
    expect(resolveRecordingTranscriber({}, onlySecondTranscribes)).toEqual({ provider: SECOND });
  });

  it("finds nobody when no connected provider transcribes, and the refusal names the setting", () => {
    expect(resolveRecordingTranscriber({}, deps({ connectedProviders: () => [] }))).toBeUndefined();
    expect(RECORDING_TRANSCRIBER_REFUSAL).toContain("tools.media.audio.models");
  });
});

describe("resolveRecordingTranscriber: a transcriber that runs on its voice key", () => {
  // SECOND stands in for ElevenLabs: its transcriber declares `transcribesOnVoiceKey`.
  const onVoiceKey = (id: string) => ({ ...transcriber(id), transcribesOnVoiceKey: true as const });

  it("is connected by its voice key, with no account of its own", () => {
    const voiceKeyed = deps({
      mediaProviders: () => [transcriber(FIRST), onVoiceKey(SECOND)],
      connectedProviders: () => [],
      voiceKeyProviders: () => [SECOND],
    });
    expect(resolveRecordingTranscribers({}, voiceKeyed)).toEqual([{ provider: SECOND }]);
  });

  it("follows the operator's provider order like any connected provider, once", () => {
    const both = deps({
      mediaProviders: () => [transcriber(FIRST), onVoiceKey(SECOND)],
      connectedProviders: () => [FIRST, SECOND],
      voiceKeyProviders: () => [SECOND],
      providerOrder: () => [SECOND, FIRST],
    });
    expect(resolveRecordingTranscribers({}, both)).toEqual([{ provider: SECOND }, { provider: FIRST }]);
  });

  it("is not connected without a voice key", () => {
    const noKey = deps({
      mediaProviders: () => [onVoiceKey(SECOND)],
      connectedProviders: () => [],
      voiceKeyProviders: () => [],
    });
    expect(resolveRecordingTranscriber({}, noKey)).toBeUndefined();
  });

  it("a voice key connects nothing whose transcriber does not run on one", () => {
    const plain = deps({
      mediaProviders: () => [transcriber(SECOND)],
      connectedProviders: () => [],
      voiceKeyProviders: () => [SECOND],
    });
    expect(resolveRecordingTranscriber({}, plain)).toBeUndefined();
  });
});

describe("resolveRecordingTranscribers: the order a recording is tried in", () => {
  // SECOND stands in for player-one-voice, the provider holding the platform's key.
  const platform = { managedProviders: () => [SECOND] };

  it("with no choice: Player One Provider first, then the operator's providers in their order", () => {
    const chain = resolveRecordingTranscribers(
      {},
      deps({ ...platform, connectedProviders: () => [FIRST], providerOrder: () => [FIRST] }),
    );
    expect(chain).toEqual([{ provider: SECOND }, { provider: FIRST }]);
  });

  it("an explicit choice leads, then Player One Provider, then the operator's providers, each once", () => {
    const picked = {
      tools: { media: { audio: { models: [{ provider: FIRST, model: "transcribe-file" }] } } },
    } as PlayerOneConfig;
    const chain = resolveRecordingTranscribers(
      picked,
      deps({ ...platform, connectedProviders: () => [FIRST, SECOND] }),
    );
    expect(chain).toEqual([{ provider: FIRST, model: "transcribe-file" }, { provider: SECOND }]);
  });

  it("without the platform's key the operator's providers follow their provider order", () => {
    const chain = resolveRecordingTranscribers({}, deps({ providerOrder: () => [SECOND, FIRST] }));
    expect(chain).toEqual([{ provider: SECOND }, { provider: FIRST }]);
  });
});

describe("transcribeWithRecordingChain: the next provider only on billing or quota", () => {
  const chain: RecordingTranscriber[] = [
    { provider: "player-one-voice" },
    { provider: "openai" },
    { provider: "groq" },
  ];

  it("moves on when a provider is out of quota or billing", async () => {
    const seen: Array<{ provider: string }> = [];
    const attempt = vi.fn(async (transcriber: RecordingTranscriber) => {
      seen.push({ provider: transcriber.provider });
      if (transcriber.provider === "player-one-voice") {
        throw new Error(
          "Audio transcription failed (HTTP 429): You exceeded your current quota, please check your plan and billing details.",
        );
      }
      if (transcriber.provider === "openai") {
        throw new Error("Audio transcription failed (HTTP 402): insufficient credits");
      }
      return { text: "ok", provider: transcriber.provider };
    });
    const warn = vi.fn();
    await expect(transcribeWithRecordingChain(chain, attempt, { warn })).resolves.toEqual({
      text: "ok",
      provider: "groq",
    });
    expect(seen.map((entry) => entry.provider)).toEqual(["player-one-voice", "openai", "groq"]);
    expect(warn).toHaveBeenCalledTimes(2);
    // Metadata only in the log: providers, never the audio or a transcript.
    expect(warn.mock.calls[0]?.[0]).toMatch(/player-one-voice cannot transcribe \(billing or quota\); trying openai/);
  });

  it("stops at any other failure, which the operator should see", async () => {
    const attempt = vi.fn(async () => {
      throw new Error("Audio transcription failed (HTTP 400): the file is not audio");
    });
    await expect(transcribeWithRecordingChain(chain, attempt)).rejects.toThrow(/HTTP 400/);
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it("throws the last provider's failure when every one is exhausted", async () => {
    const attempt = vi.fn(async (transcriber: RecordingTranscriber) => {
      throw new Error(`Audio transcription failed (HTTP 429): rate limit reached for ${transcriber.provider}`);
    });
    await expect(transcribeWithRecordingChain(chain, attempt)).rejects.toThrow(/groq/);
    expect(attempt).toHaveBeenCalledTimes(3);
  });

  it("refuses an empty chain with the setting's refusal", async () => {
    await expect(transcribeWithRecordingChain([], vi.fn())).rejects.toThrow(RECORDING_TRANSCRIBER_REFUSAL);
  });

  it("reads billing and quota as exhausted, and nothing else", () => {
    expect(isExhaustedAccountFailure(new Error("Audio transcription failed (HTTP 402): payment required"))).toBe(true);
    expect(isExhaustedAccountFailure(new Error("Audio transcription failed (HTTP 429): Too Many Requests"))).toBe(true);
    expect(isExhaustedAccountFailure(new Error("Audio transcription failed (HTTP 400): bad audio"))).toBe(false);
  });
});
