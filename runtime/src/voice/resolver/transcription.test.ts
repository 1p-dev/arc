/**
 * Who transcribes (voice-routing plan, section 03): the Transcription list's
 * chain for voice notes, recordings and attachments; the media runner's audio
 * path names a transcriber the config lists, or one on this machine, which
 * runs before the list. Its log line names what ran first, not the list's
 * first row.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { installFixtureCatalogue } from "../../../test/helpers/models.js";
import type { RecordingTranscriberDeps } from "../../media-understanding/recording-transcriber.js";
import type { MediaUnderstandingProvider } from "../../media-understanding/types.js";
import { placeKindRows } from "../../test-utils/kind-lists.js";
import { resolveTranscribing } from "./transcription.js";

const FIXTURE = "player-one-fixture-am";

const deps: RecordingTranscriberDeps = {
  mediaProviders: () => [
    { id: FIXTURE, transcribeAudio: async () => ({ text: "" }) } as unknown as MediaUnderstandingProvider,
  ],
  managedProviders: () => [],
  blockOf: () => undefined,
  providerOrder: () => [],
  authStore: { version: 1, profiles: {} },
};

let restore: (() => void) | undefined;
beforeEach(async () => {
  restore?.();
  restore = installFixtureCatalogue();
  await placeKindRows({});
});

describe("who transcribes", () => {
  it("takes the Transcription list's chain, failing over", () => {
    const route = resolveTranscribing({}, {}, deps);
    expect(route.chain.map((entry) => entry.provider)).toEqual([FIXTURE]);
    expect(route.answer.steps[0]).toMatchObject({ provider: FIXTURE, decidedBy: "list", fixed: false });
    expect(route.answer.refusal).toBeUndefined();
  });

  it("names a transcriber the config lists as running first, with the list's chain behind it", () => {
    const route = resolveTranscribing({}, { configured: "whisper-cli" }, deps);
    expect(route.chain.map((entry) => entry.provider)).toEqual([FIXTURE]);
    expect(route.answer.steps[0]).toMatchObject({ provider: "whisper-cli", decidedBy: "config" });
    expect(route.answer.steps[0]?.candidates.map((entry) => [entry.provider, entry.access])).toEqual([
      ["whisper-cli", "named"],
      [FIXTURE, "automatic"],
    ]);
  });

  it("names a transcriber on this machine as taking the clip alone, reading no list", () => {
    const route = resolveTranscribing({}, { local: "sherpa-onnx-offline" }, deps);
    expect(route.chain).toEqual([]);
    expect(route.answer.steps[0]).toMatchObject({ provider: "sherpa-onnx-offline", decidedBy: "config", fixed: true });
    expect(route.answer.refusal).toBeUndefined();
  });
});
