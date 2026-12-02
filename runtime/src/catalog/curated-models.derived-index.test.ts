import { describe, expect, it } from "vitest";
import { currentCatalogue, replaceCatalogue } from "./catalogue-holder.js";
import {
  curatedAliasRef,
  curatedImageGenerationChain,
  curatedImageModelIdsForProvider,
  curatedJudgementChain,
  curatedJudgementFallbacks,
  curatedJudgementModelIdsForProvider,
  curatedJudgementOfferedModelIdsForProvider,
  curatedJudgementOptInRefs,
  curatedMediaFallbackChain,
  curatedModelsForRole,
  curatedProviderIds,
  curatedRowsForProvider,
  isCuratedChatUnsupported,
  isDisabledModel,
} from "./curated-models.js";

describe("curated-models snapshot derived indexes", () => {
  it("returns defensive shallow copies so caller mutations never poison cached snapshot lists", () => {
    const imgChainBefore = curatedMediaFallbackChain("image");
    const docChainBefore = curatedMediaFallbackChain("document");
    const imgGenBefore = curatedImageGenerationChain();
    const judgeChainBefore = curatedJudgementChain();
    const judgeOptInBefore = curatedJudgementOptInRefs();
    const judgeFallbacksBefore = curatedJudgementFallbacks();
    const codingBefore = curatedModelsForRole("coding");
    const providersBefore = curatedProviderIds();

    const firstImgProvider = imgGenBefore[0]?.split("/")[0] ?? "openai";
    const imgIdsBefore = curatedImageModelIdsForProvider(firstImgProvider);
    const firstJudgeProvider = judgeChainBefore[0]?.split("/")[0] ?? "anthropic";
    const judgeIdsBefore = curatedJudgementModelIdsForProvider(firstJudgeProvider);
    const judgeOfferedBefore = curatedJudgementOfferedModelIdsForProvider(firstJudgeProvider);

    // Mutate every returned array and object in place.
    imgChainBefore.push("mutated/image");
    docChainBefore.push("mutated/doc");
    imgGenBefore.push("mutated/gen");
    judgeChainBefore.push("mutated/judge");
    judgeOptInBefore.push("mutated/optin");
    if (judgeFallbacksBefore[0]) {
      judgeFallbacksBefore[0].ref = "mutated/fallback";
      judgeFallbacksBefore[0].rank = 9999;
    }
    judgeFallbacksBefore.push({ ref: "mutated/extra", rank: 999 });
    codingBefore.push("mutated/coding");
    providersBefore.push("mutated-provider");
    imgIdsBefore.push("mutated-img-id");
    judgeIdsBefore.push("mutated-judge-id");
    judgeOfferedBefore.push("mutated-offered-id");

    // Subsequent reads must be unaffected.
    expect(curatedMediaFallbackChain("image")).not.toContain("mutated/image");
    expect(curatedMediaFallbackChain("document")).not.toContain("mutated/doc");
    expect(curatedImageGenerationChain()).not.toContain("mutated/gen");
    expect(curatedJudgementChain()).not.toContain("mutated/judge");
    expect(curatedJudgementOptInRefs()).not.toContain("mutated/optin");
    expect(curatedJudgementFallbacks().some((entry) => entry.ref.startsWith("mutated/"))).toBe(false);
    expect(curatedModelsForRole("coding")).not.toContain("mutated/coding");
    expect(curatedProviderIds()).not.toContain("mutated-provider");
    expect(curatedImageModelIdsForProvider(firstImgProvider)).not.toContain("mutated-img-id");
    expect(curatedJudgementModelIdsForProvider(firstJudgeProvider)).not.toContain("mutated-judge-id");
    expect(curatedJudgementOfferedModelIdsForProvider(firstJudgeProvider)).not.toContain("mutated-offered-id");
  });

  it("invalidates derived indexes immediately when the catalogue snapshot swaps", () => {
    const original = currentCatalogue();
    const provider = original.providers.find((entry) => entry.models.length > 0);
    expect(provider).toBeDefined();
    const sampleRow = provider!.models[0]!;

    // Prime caches on the original snapshot.
    const originalProviders = curatedProviderIds();
    const originalDocChain = curatedMediaFallbackChain("document");
    expect(originalProviders.length).toBeGreaterThan(0);
    expect(originalDocChain.length).toBeGreaterThan(0);

    const syntheticRow = {
      ...sampleRow,
      id: "synthetic-step1-model",
      name: "Synthetic Step1 Model",
      alias: "synthetic-step1-alias",
      recommended: true,
      manualOnly: false,
      input: ["text", "image", "document"] as Array<"text" | "image" | "document">,
      capabilities: {
        ...sampleRow.capabilities,
        agentic: "native" as const,
        chat: "native" as const,
        image: "native" as const,
        judgement: "native" as const,
      },
    };
    const disabledRow = {
      ...sampleRow,
      id: "synthetic-disabled-model",
      name: "Synthetic Disabled Model",
    };

    const nextSnapshot = {
      ...original,
      revision: original.revision + 1,
      providers: [
        {
          ...provider!,
          models: [syntheticRow],
          disabled: [disabledRow],
        },
      ],
    };

    try {
      replaceCatalogue(nextSnapshot);
      expect(curatedProviderIds()).toEqual([provider!.id]);
      expect(curatedRowsForProvider(provider!.id).map((m) => m.id)).toEqual(["synthetic-step1-model"]);
      expect(curatedMediaFallbackChain("document")).toEqual([`${provider!.id}/synthetic-step1-model`]);
      expect(curatedImageGenerationChain()).toEqual([`${provider!.id}/synthetic-step1-model`]);
      expect(curatedImageModelIdsForProvider(provider!.id)).toEqual(["synthetic-step1-model"]);
      expect(curatedJudgementChain()).toEqual([`${provider!.id}/synthetic-step1-model`]);
      expect(curatedJudgementModelIdsForProvider(provider!.id)).toEqual(["synthetic-step1-model"]);
      expect(isDisabledModel(`${provider!.id}/synthetic-disabled-model`)).toBe(true);
      expect(isDisabledModel("synthetic-disabled-model")).toBe(true);
      expect(isDisabledModel(`${provider!.id}/synthetic-step1-model`)).toBe(false);
      expect(curatedAliasRef("synthetic-step1-alias")).toEqual({
        provider: provider!.id,
        id: "synthetic-step1-model",
      });
      expect(isCuratedChatUnsupported(provider!.id, "synthetic-step1-model")).toBe(false);
    } finally {
      replaceCatalogue(original);
    }

    // Restoring original snapshot restores original answers.
    expect(curatedProviderIds()).toEqual(originalProviders);
    expect(curatedMediaFallbackChain("document")).toEqual(originalDocChain);
    expect(isDisabledModel(`${provider!.id}/synthetic-disabled-model`)).toBe(false);
    expect(curatedAliasRef("synthetic-step1-alias")).toBeUndefined();
  });
});
