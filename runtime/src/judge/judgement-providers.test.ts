import { describe, expect, it } from "vitest";
import { curatedJudgementChain, curatedJudgementFallbackChain } from "../catalog/curated-models.js";
import type { DecisionsEndpoint } from "./decisions-endpoints.js";
import {
  decisionsEndpointFor,
  judgementAdapters,
  judgementChain,
  judgementDefaultFor,
  judgementOfferedModelIds,
  judgementProviderIds,
} from "./judgement-providers.js";

const acme: DecisionsEndpoint = {
  provider: "acme-decide",
  baseUrl: "https://decide.acme.example/v1",
  models: ["decider-1", "decider-2"],
};
const sources = (endpoints: DecisionsEndpoint[]) => ({ endpoints: () => endpoints });

describe("the providers the judge can call", () => {
  it("are the catalogue's, the native ones first and then each fallback provider's first model", () => {
    const none = sources([]);
    expect(judgementProviderIds(none)).toEqual(["typesafe", "openai", "vercel-ai-gateway", "openrouter"]);
    expect(judgementChain(none)).toEqual([...curatedJudgementChain(), ...curatedJudgementFallbackChain()]);
    expect(judgementChain(none)).toEqual([
      "typesafe/jev-1.13.0",
      "openai/gpt-6-luna",
      "vercel-ai-gateway/typesafe-ai/jev-1.13.0",
    ]);
  });

  it("take a decisions endpoint after the catalogue's, with its first model as its default", () => {
    const one = sources([acme]);
    expect(judgementProviderIds(one)).toContain("acme-decide");
    // After the native providers, before the fallbacks: it was connected for nothing but judging.
    expect(judgementChain(one)).toEqual([
      ...curatedJudgementChain(),
      "acme-decide/decider-1",
      ...curatedJudgementFallbackChain(),
    ]);
    expect(judgementDefaultFor("acme-decide", one)).toBe("decider-1");
    expect(judgementOfferedModelIds("acme-decide", one)).toEqual(["decider-1", "decider-2"]);
    expect(decisionsEndpointFor("acme-decide", one)).toEqual(acme);
  });

  it("never let a decisions endpoint stand in for a catalogue provider of the same id", () => {
    const impostor = sources([{ ...acme, provider: "typesafe" }]);
    const adapters = judgementAdapters(impostor).filter((adapter) => adapter.provider === "typesafe");
    expect(adapters).toHaveLength(1);
    expect(judgementChain(impostor)).toEqual(judgementChain(sources([])));
    expect(decisionsEndpointFor("typesafe", impostor)).toBeUndefined();
  });

  it("give Vercel AI Gateway and OpenAI a default, so either one alone gives the system a judge", () => {
    expect(judgementDefaultFor("vercel-ai-gateway", sources([]))).toBe("typesafe-ai/jev-1.13.0");
    expect(judgementDefaultFor("openai", sources([]))).toBe("gpt-6-luna");
    expect(judgementOfferedModelIds("vercel-ai-gateway", sources([]))).toContain("microsoft/microsoft-decision-1");
  });
});
