import { describe, expect, it } from "vitest";
import { fixtureCatalogue, useFixtureCatalogue } from "../../test/helpers/models.js";
import { MODEL_KINDS } from "./catalogue-format.js";
import { bundledCatalogue, replaceCatalogue } from "./catalogue-holder.js";
import {
  CURATED,
  curatedBareModelCandidates,
  curatedDefaultFor,
  curatedDefaultsFor,
  curatedImageGenerationChain,
  curatedJudgementChain,
  curatedKindDispatchId,
  curatedKindModel,
  curatedKindModels,
  curatedKindProviders,
  curatedKindSuccessor,
  curatedMediaFallbackChain,
  curatedModelsForRole,
  curatedRowsForProvider,
  curatedSuccessor,
  isCuratedChatUnsupported,
  isCuratedModel,
  isCuratedProvider,
  listSupersededModels,
  recommendedModelForProvider,
} from "./curated-models.js";

// The readers of the kind blocks (speech, transcription, realtime, embedding),
// on the fixture catalogue. The fixture's player-one-fixture-l6 provider has no chat
// models and one block of each kind, as a voice or embedding provider does.

useFixtureCatalogue();

const KINDS_PROVIDER = "player-one-fixture-l6";

function kindIds(): string[] {
  const entry = fixtureCatalogue().providers.find((provider) => provider.id === KINDS_PROVIDER);
  return MODEL_KINDS.flatMap((kind) => {
    const block = entry?.kinds?.[kind];
    return block
      ? [...block.models, ...block.disabled]
          .flatMap((row) => [row.id, ...(row.otherIds ?? [])])
          .concat(Object.keys(block.superseded))
      : [];
  });
}

describe("a kind row never reaches a chat surface", () => {
  it("leaves a provider with only kind rows uncurated for chat, with no rows and no default", () => {
    expect(curatedKindModels("speech", KINDS_PROVIDER).length).toBeGreaterThan(0);
    expect(curatedRowsForProvider(KINDS_PROVIDER)).toEqual([]);
    expect(isCuratedProvider(KINDS_PROVIDER)).toBe(false);
    expect(recommendedModelForProvider(KINDS_PROVIDER)).toBeNull();
    expect((CURATED as Record<string, unknown[]>)[KINDS_PROVIDER]).toEqual([]);
  });

  it("answers no chat reader for any kind id, spelling or superseded key", () => {
    const ids = kindIds();
    expect(ids.length).toBeGreaterThan(10);
    const chains = [
      ...curatedMediaFallbackChain("image"),
      ...curatedMediaFallbackChain("document"),
      ...curatedImageGenerationChain(),
      ...curatedJudgementChain(),
      ...curatedModelsForRole("chat"),
      ...curatedModelsForRole("agentic"),
    ];
    for (const id of ids) {
      expect(isCuratedModel(KINDS_PROVIDER, id), id).toBe(false);
      expect(curatedSuccessor(KINDS_PROVIDER, id), id).toBeUndefined();
      expect(isCuratedChatUnsupported(KINDS_PROVIDER, id), id).toBe(false);
      expect(curatedBareModelCandidates(id), id).toEqual([]);
      expect(
        chains.some((ref) => ref.endsWith(`/${id}`)),
        id,
      ).toBe(false);
    }
    expect(listSupersededModels().some((entry) => entry.provider === KINDS_PROVIDER)).toBe(false);
  });
});

describe("curatedKindModels and curatedKindModel", () => {
  it("lists a block's current rows in file order, each carrying its provider", () => {
    expect(curatedKindModels("speech", KINDS_PROVIDER).map((row) => row.id)).toEqual([
      "speech-fast",
      "speech-expressive",
      "speech-classic",
    ]);
    expect(curatedKindModels("speech", KINDS_PROVIDER).every((row) => row.provider === KINDS_PROVIDER)).toBe(true);
    expect(curatedKindModels("embedding", KINDS_PROVIDER)[1]).toMatchObject({
      input: ["text", "image", "audio"],
      dimensions: 3072,
      dimensionOptions: [768, 1536, 3072],
    });
  });

  it("is empty for a provider or kind the catalogue has no block for", () => {
    const chatProvider = fixtureCatalogue().providers.find((provider) => provider.models.length > 0)?.id ?? "";
    expect(chatProvider).not.toBe("");
    expect(curatedKindModels("speech", chatProvider)).toEqual([]);
    expect(curatedKindModels("speech", "no-such-provider")).toEqual([]);
  });

  it("finds a row by id or other id in any case, and by a dated snapshot, but never a sibling", () => {
    expect(curatedKindModel("speech", KINDS_PROVIDER, "speech-fast")?.id).toBe("speech-fast");
    expect(curatedKindModel("speech", KINDS_PROVIDER, " Speech-Quick ")?.id).toBe("speech-fast");
    expect(curatedKindModel("speech", KINDS_PROVIDER, "speech-fast-2026-01-15")?.id).toBe("speech-fast");
    expect(curatedKindModel("speech", KINDS_PROVIDER, "speech-quick-20260115")?.id).toBe("speech-fast");
    expect(curatedKindModel("speech", KINDS_PROVIDER, "speech-classic-hd")).toBeUndefined();
    expect(curatedKindModel("speech", KINDS_PROVIDER, "")).toBeUndefined();
  });

  it("keeps each kind to its own block, and a paused row out of the current rows", () => {
    expect(curatedKindModel("speech", KINDS_PROVIDER, "transcribe-file")).toBeUndefined();
    expect(curatedKindModel("transcription", KINDS_PROVIDER, "transcribe-file")?.realtime).toBe(false);
    expect(curatedKindModel("speech", KINDS_PROVIDER, "speech-paused")).toBeUndefined();
  });
});

describe("curatedKindSuccessor and curatedKindDispatchId", () => {
  it("moves a superseded id, or a dated snapshot of one, to its successor in the same block", () => {
    expect(curatedKindSuccessor("speech", KINDS_PROVIDER, "speech-old")).toBe("speech-fast");
    expect(curatedKindSuccessor("speech", KINDS_PROVIDER, "Speech-Old-2025-01-01")).toBe("speech-fast");
    expect(curatedKindSuccessor("transcription", KINDS_PROVIDER, "transcribe-old")).toBe("transcribe-file");
    expect(curatedKindSuccessor("transcription", KINDS_PROVIDER, "speech-old")).toBeUndefined();
    expect(curatedKindSuccessor("speech", KINDS_PROVIDER, "speech-fast")).toBeUndefined();
  });

  it("sends a spelling as its row id, a superseded id as its successor, and anything else as written", () => {
    expect(curatedKindDispatchId("speech", KINDS_PROVIDER, "speech-quick")).toBe("speech-fast");
    expect(curatedKindDispatchId("speech", KINDS_PROVIDER, "speech-old")).toBe("speech-fast");
    expect(curatedKindDispatchId("speech", KINDS_PROVIDER, "speech-fast")).toBe("speech-fast");
    expect(curatedKindDispatchId("speech", KINDS_PROVIDER, "custom-voice-model")).toBe("custom-voice-model");
  });
});

describe("curatedKindProviders", () => {
  it("names the providers with a current row of the kind for an id, and none for a stranger", () => {
    expect(curatedKindProviders("speech", "speech-quick")).toEqual([KINDS_PROVIDER]);
    expect(curatedKindProviders("transcription", "speech-quick")).toEqual([]);
    expect(curatedKindProviders("speech", "no-such-model")).toEqual([]);
  });
});

describe("curatedDefaultFor across kinds", () => {
  it("answers each kind purpose from that kind's block", () => {
    expect(curatedDefaultFor(KINDS_PROVIDER, "speech")).toBe("speech-fast");
    expect(curatedDefaultFor(KINDS_PROVIDER, "narration")).toBe("speech-expressive");
    expect(curatedDefaultFor(KINDS_PROVIDER, "transcription")).toBe("transcribe-file");
    expect(curatedDefaultFor(KINDS_PROVIDER, "realtime-transcription")).toBe("transcribe-live");
    expect(curatedDefaultFor(KINDS_PROVIDER, "realtime-voice")).toBe("realtime-talk");
    expect(curatedDefaultFor(KINDS_PROVIDER, "embedding")).toBe("embed-text");
  });

  it("answers nothing where no row carries the purpose, and keeps chat purposes on chat rows", () => {
    expect(curatedDefaultFor(KINDS_PROVIDER, "image-description")).toBeUndefined();
    const chatProvider = fixtureCatalogue().providers.find((provider) => provider.models.length > 0)?.id ?? "";
    expect(curatedDefaultFor(chatProvider, "speech")).toBeUndefined();
    expect(curatedDefaultsFor("embedding")).toEqual([{ provider: KINDS_PROVIDER, id: "embed-text" }]);
  });

  it("reads the catalogue in hand at call time", () => {
    replaceCatalogue(bundledCatalogue());
    expect(curatedKindModels("speech", KINDS_PROVIDER)).toEqual([]);
    expect(curatedDefaultFor(KINDS_PROVIDER, "speech")).toBeUndefined();
    replaceCatalogue(fixtureCatalogue());
    expect(curatedDefaultFor(KINDS_PROVIDER, "speech")).toBe("speech-fast");
  });
});
