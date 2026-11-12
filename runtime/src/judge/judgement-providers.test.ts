import { describe, expect, it, vi } from "vitest";
import { getKnownProvider } from "../agents/providers/known-providers.js";
import { CURATED, curatedJudgementChain, curatedJudgementFallbackChain } from "../catalog/curated-models.js";
import type { DecisionsEndpoint } from "./decisions-endpoints.js";
import {
  decisionsEndpointFor,
  judgementAdapters,
  judgementChain,
  judgementDefaultFor,
  judgementOfferedModelIds,
  judgementOptInRefs,
  judgementProviderIds,
} from "./judgement-providers.js";
import { judge, judgementCandidates, type JudgeServiceDeps } from "./service.js";
import { JudgementError } from "./types.js";

const acme: DecisionsEndpoint = {
  provider: "acme-decide",
  baseUrl: "https://decide.acme.example/v1",
  models: ["decider-1", "decider-2"],
  api: "openai-decisions",
};
const sources = (endpoints: DecisionsEndpoint[]) => ({ endpoints: () => endpoints });

describe("the providers the judge can call", () => {
  it("are the catalogue's, the native ones first and then each fallback provider's first model", () => {
    const none = sources([]);
    // Exactly the catalogue's providers with decision rows, each on its file's wire, and no list of the judge's own.
    const withRows = new Set(
      Object.values(CURATED)
        .flat()
        .filter((row) => row.capabilities?.judgement === "native" || row.capabilities?.judgement === "limited")
        .map((row) => row.provider),
    );
    expect(judgementProviderIds(none).toSorted()).toEqual([...withRows].toSorted());
    expect(judgementProviderIds(none)).toEqual(["typesafe", "openai", "vercel-ai-gateway", "openrouter", "google"]);
    expect(judgementChain(none)).toEqual([...curatedJudgementChain(), ...curatedJudgementFallbackChain()]);
    expect(judgementChain(none)).toEqual([
      "typesafe/jev-1.13.0",
      "openai/gpt-6-luna",
      "vercel-ai-gateway/typesafe-ai/jev-1.13.0",
      // Last, whatever the index's order: a fallback rank moves no existing judge. OpenRouter's is 1, Google's 2.
      "openrouter/typesafe/jev-1.13",
      "google/gemini-decision-1",
    ]);
  });

  it("take a decisions endpoint after the catalogue's, every model of it, with its first model as its default", () => {
    const one = sources([acme]);
    expect(judgementProviderIds(one)).toContain("acme-decide");
    // After the native providers, before the fallbacks: it was connected for nothing but judging. Its second model
    // stands behind its first, so a model the endpoint no longer serves falls back to its next.
    expect(judgementChain(one)).toEqual([
      ...curatedJudgementChain(),
      "acme-decide/decider-1",
      "acme-decide/decider-2",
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

/** The decision models that would answer, in order, for a tenant with exactly these providers connected. */
function tenantChain(connected: readonly string[], endpoints: DecisionsEndpoint[] = []): string[] {
  const none = sources(endpoints);
  const deps: JudgeServiceDeps = {
    chain: () => judgementChain(none),
    optIns: judgementOptInRefs,
    adapters: judgementAdapters(none),
    isConnected: (provider) => connected.includes(provider),
    isSwitchedOff: () => false,
    resolveApiKey: async () => "k",
    resolveBaseUrl: () => undefined,
    sleep: async () => {},
    now: () => 0,
  };
  return judgementCandidates({}, deps).map((target) => `${target.provider}/${target.model}`);
}

describe("OpenRouter's decision models in the judge's chain", () => {
  const OPENROUTER = "openrouter/typesafe/jev-1.13";
  const existing = ["typesafe", "openai", "vercel-ai-gateway"] as const;

  it("move no existing judge: for every mix of TypeSafe, OpenAI and Vercel, an OpenRouter key only adds itself last", () => {
    // Every subset of the three providers that judged before OpenRouter did.
    for (let mask = 0; mask < 1 << existing.length; mask++) {
      const before = existing.filter((_, bit) => mask & (1 << bit));
      expect(tenantChain([...before, "openrouter"]), before.join("+") || "no other key").toEqual([
        ...tenantChain(before),
        OPENROUTER,
      ]);
    }
    // The three together keep the order they had before OpenRouter joined the chain.
    expect(tenantChain(existing)).toEqual([
      "typesafe/jev-1.13.0",
      "openai/gpt-6-luna",
      "vercel-ai-gateway/typesafe-ai/jev-1.13.0",
    ]);
  });

  it("stands behind Vercel AI Gateway although the index lists OpenRouter first", () => {
    expect(tenantChain(["vercel-ai-gateway", "openrouter"])).toEqual([
      "vercel-ai-gateway/typesafe-ai/jev-1.13.0",
      OPENROUTER,
    ]);
  });

  it("gives a tenant with only an OpenRouter key a judge, led by Jev", () => {
    expect(tenantChain(["openrouter"])).toEqual([OPENROUTER]);
    expect(judgementDefaultFor("openrouter", sources([]))).toBe("typesafe/jev-1.13");
  });

  it("comes after a connected decisions endpoint too, which stays ahead of every fallback", () => {
    expect(tenantChain(["openrouter", "acme-decide"], [acme])).toEqual([
      "acme-decide/decider-1",
      "acme-decide/decider-2",
      OPENROUTER,
    ]);
  });

  it("offers all five decision models for choosing, and puts only the first in the chain", () => {
    expect(judgementOfferedModelIds("openrouter", sources([]))).toEqual([
      "typesafe/jev-1.13",
      "microsoft/microsoft-decision-1",
      "perplexity/pplx-decider-v1.2",
      "openai/gpt-6-luna-decisions",
      "google/gemini-decision-1",
    ]);
    expect(judgementChain(sources([])).filter((ref) => ref.startsWith("openrouter/"))).toEqual([OPENROUTER]);
  });
});

describe("Google's Gemini Decision in the judge's chain", () => {
  const GOOGLE = "google/gemini-decision-1";
  const before = ["typesafe", "openai", "vercel-ai-gateway", "openrouter"] as const;

  it("moves no existing judge: for every mix of the providers that judged before it, a Google key only adds itself last", () => {
    // Every subset of the four providers that judged before Google did. The index lists Google ahead of TypeSafe,
    // Vercel AI Gateway and OpenRouter, so without its rank a Google key would lead the fallbacks.
    for (let mask = 0; mask < 1 << before.length; mask++) {
      const others = before.filter((_, bit) => mask & (1 << bit));
      expect(tenantChain([...others, "google"]), others.join("+") || "no other key").toEqual([
        ...tenantChain(others),
        GOOGLE,
      ]);
    }
  });

  it("stands behind OpenRouter and Vercel AI Gateway although the index lists Google before both", () => {
    expect(tenantChain(["google", "openrouter", "vercel-ai-gateway"])).toEqual([
      "vercel-ai-gateway/typesafe-ai/jev-1.13.0",
      "openrouter/typesafe/jev-1.13",
      GOOGLE,
    ]);
  });

  it("gives a tenant with only a Google key a judge, the one decision model Google serves", () => {
    expect(tenantChain(["google"])).toEqual([GOOGLE]);
    expect(judgementDefaultFor("google", sources([]))).toBe("gemini-decision-1");
    expect(judgementOfferedModelIds("google", sources([]))).toEqual(["gemini-decision-1"]);
    expect(judgementChain(sources([])).filter((ref) => ref.startsWith("google/"))).toEqual([GOOGLE]);
  });

  it("comes after a connected decisions endpoint too, which stays ahead of every fallback", () => {
    expect(tenantChain(["google", "acme-decide"], [acme])).toEqual([
      "acme-decide/decider-1",
      "acme-decide/decider-2",
      GOOGLE,
    ]);
  });

  it("is called by its wire's adapter, which takes all three kinds of question", () => {
    const adapter = judgementAdapters(sources([])).find((candidate) => candidate.provider === "google");
    expect(adapter?.supports).toEqual(["choice", "score", "noul"]);
  });
});

describe("the catalogue providers' decisions addresses, built from their files and their connections' bases", () => {
  it("are the ones the judge posted to when each adapter fixed its own", async () => {
    // Each provider's connection base as the registry gives it (providerEndpoint's fallback), against the address the
    // judge's own adapter for it posted to before the wire was data.
    const before: Record<string, string> = {
      typesafe: "https://api.typesafe.ai/v1/systemone",
      openai: "https://api.openai.com/v1/decisions",
      "vercel-ai-gateway": "https://ai-gateway.vercel.sh/v1/decisions",
      openrouter: "https://openrouter.ai/api/alpha/decisions",
      google: "https://generativelanguage.googleapis.com/v1beta/decisions",
    };
    const adapters = judgementAdapters(sources([]));
    expect(adapters.map((adapter) => adapter.provider).toSorted()).toEqual(Object.keys(before).toSorted());
    for (const adapter of adapters) {
      const fetchFn = vi.fn(async () => new Response("{}", { status: 500 })) as unknown as typeof fetch;
      await adapter
        .judge({
          model: "m",
          apiKey: "k",
          baseUrl: getKnownProvider(adapter.provider)?.baseUrl,
          state: "s",
          questions: { ok: { type: "noul", instructions: "Fine?" } },
          signal: new AbortController().signal,
          fetchFn,
        })
        .catch(() => undefined);
      expect((fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0]?.[0], adapter.provider).toBe(
        before[adapter.provider],
      );
    }
  });
});

describe("a decisions endpoint's rank and wire", () => {
  const ranked = (rank: number): DecisionsEndpoint => ({ ...acme, rank });

  it("takes its place among the catalogue's fallbacks by rank, ahead of a catalogue fallback of the same rank", () => {
    const all = ["typesafe", "openai", "vercel-ai-gateway", "openrouter", "google", "acme-decide"];
    const acmeRefs = ["acme-decide/decider-1", "acme-decide/decider-2"];
    const lead = "typesafe/jev-1.13.0";
    const unranked = ["openai/gpt-6-luna", "vercel-ai-gateway/typesafe-ai/jev-1.13.0"];
    // The catalogue's ranks: OpenAI and Vercel none (0), OpenRouter 1, Google 2.
    expect(tenantChain(all, [ranked(1)])).toEqual([
      lead,
      ...unranked,
      ...acmeRefs,
      "openrouter/typesafe/jev-1.13",
      "google/gemini-decision-1",
    ]);
    expect(tenantChain(all, [ranked(2)])).toEqual([
      lead,
      ...unranked,
      "openrouter/typesafe/jev-1.13",
      ...acmeRefs,
      "google/gemini-decision-1",
    ]);
    expect(tenantChain(all, [ranked(9)])).toEqual([
      lead,
      ...unranked,
      "openrouter/typesafe/jev-1.13",
      "google/gemini-decision-1",
      ...acmeRefs,
    ]);
    // Never ahead of the native lead, whatever its rank.
    expect(tenantChain(all, [ranked(1)])[0]).toBe(lead);
  });

  it("keeps two endpoints in store order within a rank, and orders them by rank across ranks", () => {
    const beta: DecisionsEndpoint = { ...acme, provider: "beta-decide", models: ["b-1"] };
    expect(tenantChain(["acme-decide", "beta-decide"], [acme, beta])).toEqual([
      "acme-decide/decider-1",
      "acme-decide/decider-2",
      "beta-decide/b-1",
    ]);
    expect(tenantChain(["acme-decide", "beta-decide"], [ranked(3), beta])).toEqual([
      "beta-decide/b-1",
      "acme-decide/decider-1",
      "acme-decide/decider-2",
    ]);
  });

  it("is called through the wire its connection names", async () => {
    const onEnvelope: DecisionsEndpoint = {
      ...acme,
      api: "typesafe-decisions",
      baseUrl: "https://decide.acme.example/v1",
    };
    const adapter = judgementAdapters(sources([onEnvelope])).find((candidate) => candidate.provider === "acme-decide");
    const fetchFn = vi.fn(
      async () => new Response(JSON.stringify({ answers: { ok: { type: "noul", noul: 0.9 } } }), { status: 200 }),
    ) as unknown as typeof fetch;
    const result = await adapter?.judge({
      model: "decider-1",
      apiKey: "k",
      baseUrl: onEnvelope.baseUrl,
      state: "s",
      questions: { ok: { type: "noul", instructions: "Fine?" } },
      signal: new AbortController().signal,
      fetchFn,
    });
    expect((fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).toBe(
      "https://decide.acme.example/v1/systemone",
    );
    expect(result?.answers.ok).toEqual({ type: "noul", noul: 0.9 });
  });

  it("falls back from an endpoint's first model to its second when the first is gone", async () => {
    const tried: string[] = [];
    const deps: JudgeServiceDeps = {
      chain: () => judgementChain(sources([acme])),
      optIns: judgementOptInRefs,
      adapters: [
        {
          provider: "acme-decide",
          supports: ["choice", "score", "noul"],
          judge: async ({ model, questions }) => {
            tried.push(model);
            if (model === "decider-1") {
              throw new JudgementError("bad_response", "acme-decide: no such model", 404);
            }
            return {
              model,
              answers: Object.fromEntries(Object.keys(questions).map((id) => [id, { type: "noul" as const, noul: 1 }])),
            };
          },
        },
      ],
      isConnected: (provider) => provider === "acme-decide",
      isSwitchedOff: () => false,
      resolveApiKey: async () => "k",
      resolveBaseUrl: () => acme.baseUrl,
      sleep: async () => {},
      now: () => 0,
    };
    const result = await judge({ state: "s", questions: { ok: { type: "noul", instructions: "Fine?" } } }, deps);
    expect(tried).toEqual(["decider-1", "decider-2"]);
    expect(result).toMatchObject({ provider: "acme-decide", model: "decider-2" });
  });
});
