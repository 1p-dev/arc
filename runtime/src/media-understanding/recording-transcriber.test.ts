/**
 * Who transcribes a voice recording from the web chat: the operator's choice in
 * the audio models first; else the first connected provider with a catalogue
 * transcription default and a transcriber here, in the operator's provider
 * order; else nobody. On the fixture catalogue, with fake providers.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installFixtureCatalogue } from "../../test/helpers/models.js";
import type { EasyConfig } from "../config/config.js";
import {
  RECORDING_TRANSCRIBER_REFUSAL,
  type RecordingTranscriberDeps,
  resolveRecordingTranscriber,
} from "./recording-transcriber.js";
import type { MediaUnderstandingProvider } from "./types.js";

// Two fixture providers with a file transcription default.
const FIRST = "easy-fixture-am";
const SECOND = "easy-fixture-l6";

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
    } as EasyConfig;
    expect(resolveRecordingTranscriber(cfg, deps())).toEqual({ provider: SECOND, model: "transcribe-file" });
  });

  it("skips a CLI entry and takes the first provider entry, with no model when it names none", () => {
    const cfg = {
      tools: { media: { audio: { models: [{ type: "cli", command: "transcribe" }, { provider: FIRST }] } } },
    } as EasyConfig;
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

  it("keeps the managed provider when the operator also connected one that transcribes, until the operator picks", () => {
    const alsoConnected = deps({
      managedProviders: () => [SECOND],
      connectedProviders: () => [FIRST],
      providerOrder: () => [FIRST],
    });
    expect(resolveRecordingTranscriber({}, alsoConnected)).toEqual({ provider: SECOND });
    const picked = { tools: { media: { audio: { models: [{ provider: FIRST }] } } } } as EasyConfig;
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
