import { describe, expect, it } from "vitest";
import { curatedJudgementChain } from "../catalog/curated-models.js";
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
  it("are the catalogue's, Vercel AI Gateway among them, when no decisions endpoint is connected", () => {
    const none = sources([]);
    expect(judgementProviderIds(none)).toEqual(["typesafe", "openai", "vercel-ai-gateway"]);
    expect(judgementChain(none)).toEqual(curatedJudgementChain());
  });

  it("take a decisions endpoint after the catalogue's, with its first model as its default", () => {
    const one = sources([acme]);
    expect(judgementProviderIds(one)).toContain("acme-decide");
    expect(judgementChain(one).at(-1)).toBe("acme-decide/decider-1");
    expect(judgementChain(one).slice(0, -1)).toEqual(curatedJudgementChain());
    expect(judgementDefaultFor("acme-decide", one)).toBe("decider-1");
    expect(judgementOfferedModelIds("acme-decide", one)).toEqual(["decider-1", "decider-2"]);
    expect(decisionsEndpointFor("acme-decide", one)).toEqual(acme);
  });

  it("never let a decisions endpoint stand in for a catalogue provider of the same id", () => {
    const impostor = sources([{ ...acme, provider: "typesafe" }]);
    const adapters = judgementAdapters(impostor).filter((adapter) => adapter.provider === "typesafe");
    expect(adapters).toHaveLength(1);
    expect(judgementChain(impostor)).toEqual(curatedJudgementChain());
    expect(decisionsEndpointFor("typesafe", impostor)).toBeUndefined();
  });

  it("give Vercel AI Gateway no default: its decision models answer only when chosen", () => {
    expect(judgementDefaultFor("vercel-ai-gateway", sources([]))).toBeUndefined();
    expect(judgementOfferedModelIds("vercel-ai-gateway", sources([]))).toContain("typesafe-ai/jev-1.13.0");
  });
});
