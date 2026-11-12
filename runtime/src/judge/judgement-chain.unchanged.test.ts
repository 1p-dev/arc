import { describe, expect, it } from "vitest";
import type { JudgementQuestion, JudgementQuestions } from "../canon/judgement-contract.js";
import { curatedDispatchModelId, curatedTokenizerFamily } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { estimateTokensFromText } from "../sessions/tokenizer-calibration.js";
import type { DecisionsEndpoint } from "./decisions-endpoints.js";
import {
  judgementAdapters,
  judgementChain,
  judgementOfferedModelIds,
  judgementOptInRefs,
  judgementProviderIds,
} from "./judgement-providers.js";
import { judge, judgementCandidates, type JudgeServiceDeps } from "./service.js";
import type { JudgementAdapter } from "./types.js";

/**
 * The judge picks exactly what it picked before decision providers became
 * catalogue data (plan one-provider-connection, phase 3): for every mix of the
 * five decision providers a tenant can have connected, with and without a
 * decisions endpoint of its own, the same chain in the same order, the same
 * model for an operator's choice and for a pin, and the same budget for one
 * call. Only APIs that predate the change are used, so this file ran green
 * against the code before it, as the baseline.
 */

/** Every decision model the judge would try, in order, for a tenant with all five providers connected. */
const FULL_ORDER = [
  "typesafe/jev-1.13.0",
  "openai/gpt-6-luna",
  "vercel-ai-gateway/typesafe-ai/jev-1.13.0",
  "openrouter/typesafe/jev-1.13",
  "google/gemini-decision-1",
] as const;
const PROVIDERS = ["typesafe", "openai", "vercel-ai-gateway", "openrouter", "google"] as const;

// One model and no rank: an endpoint as every one was connected before an endpoint could name its wire or rank.
const acme = {
  provider: "acme-decide",
  baseUrl: "https://decide.acme.example/v1",
  models: ["decider-1"],
  api: "openai-decisions",
} as DecisionsEndpoint;

const providerOf = (ref: string) => ref.slice(0, ref.indexOf("/"));

function subsets<T>(items: readonly T[]): T[][] {
  return Array.from({ length: 1 << items.length }, (_, mask) => items.filter((_, bit) => mask & (1 << bit)));
}

/** A stand-in adapter that answers every question and counts its calls. */
function counting(provider: string, calls: Map<string, number>): JudgementAdapter {
  return {
    provider,
    supports: ["choice", "score", "noul"],
    judge: async ({ model, questions }) => {
      calls.set(provider, (calls.get(provider) ?? 0) + 1);
      return {
        model,
        answers: Object.fromEntries(Object.keys(questions).map((id) => [id, { type: "noul" as const, noul: 0.5 }])),
      };
    },
  };
}

/** The production chain, catalogue and adapters list, with exactly `connected` connected and no network. */
function tenant(
  connected: readonly string[],
  endpoints: DecisionsEndpoint[] = [],
  calls = new Map<string, number>(),
): JudgeServiceDeps {
  const sources = { endpoints: () => endpoints };
  // The production adapters list says which providers are callable; each is replaced by a counter.
  const callable = judgementAdapters(sources).map((adapter) => adapter.provider);
  return {
    chain: () => judgementChain(sources),
    optIns: judgementOptInRefs,
    adapters: callable.map((provider) => counting(provider, calls)),
    isConnected: (provider) => connected.includes(provider),
    isSwitchedOff: () => false,
    resolveApiKey: async () => "k",
    resolveBaseUrl: () => undefined,
    sleep: async () => {},
    now: () => 0,
    dispatchModelId: curatedDispatchModelId,
  };
}

const refsOf = (deps: JudgeServiceDeps, params: { cfg?: PlayerOneConfig; model?: string } = {}) =>
  judgementCandidates(params, deps).map((target) => `${target.provider}/${target.model}`);
const choosing = (judgementModel: string): PlayerOneConfig => ({ agents: { defaults: { judgementModel } } });

describe("the judge's chain and picks, unchanged by decision providers becoming catalogue data", () => {
  it("can call the same five catalogue providers", () => {
    expect([...judgementProviderIds({ endpoints: () => [] })].toSorted()).toEqual([...PROVIDERS].toSorted());
    expect(judgementChain({ endpoints: () => [] })).toEqual(FULL_ORDER);
  });

  it("tries, for every mix of connected providers, the fixed order with the unconnected left out", () => {
    for (const connected of subsets(PROVIDERS)) {
      expect(refsOf(tenant(connected)), connected.join("+") || "none").toEqual(
        FULL_ORDER.filter((ref) => connected.includes(providerOf(ref) as (typeof PROVIDERS)[number])),
      );
    }
  });

  it("puts a decisions endpoint with no rank after the native lead and ahead of every fallback, for every mix", () => {
    const order = [FULL_ORDER[0], "acme-decide/decider-1", ...FULL_ORDER.slice(1)];
    for (const connected of subsets([...PROVIDERS, "acme-decide"])) {
      expect(refsOf(tenant(connected, [acme])), connected.join("+") || "none").toEqual(
        order.filter((ref) => connected.includes(providerOf(ref))),
      );
    }
  });

  it("answers an operator's choice of any offered model with that model first, and the rest of the order behind it", () => {
    for (const connected of subsets(PROVIDERS)) {
      const usable = FULL_ORDER.filter((ref) => connected.includes(providerOf(ref) as (typeof PROVIDERS)[number]));
      for (const provider of PROVIDERS) {
        for (const id of judgementOfferedModelIds(provider, { endpoints: () => [] })) {
          const chosen = `${provider}/${curatedDispatchModelId(provider, id)}`;
          const label = `${connected.join("+") || "none"} choosing ${provider}/${id}`;
          const expected = connected.includes(provider) ? [chosen, ...usable.filter((ref) => ref !== chosen)] : usable;
          expect(refsOf(tenant(connected), { cfg: choosing(`${provider}/${id}`) }), label).toEqual(expected);
        }
      }
    }
  });

  it("answers a pin of provider/model with that model alone, on a connected provider only", () => {
    for (const connected of subsets(PROVIDERS)) {
      for (const ref of FULL_ORDER) {
        const label = `${connected.join("+") || "none"} pinning ${ref}`;
        const on = connected.includes(providerOf(ref) as (typeof PROVIDERS)[number]);
        expect(refsOf(tenant(connected), { model: ref }), label).toEqual(on ? [ref] : []);
      }
    }
  });

  it("holds every chain model to Jev's budget: a 50k request in one call, a 75k one split", async () => {
    // Three or two questions of about 25k tokens each, in the answering model's own tokenizer family: the
    // total budget (60k, from Jev's 64k) takes two in one call and splits three, and the question budget
    // (30k, from Jev's 32k) takes each one.
    const question = (family: string, target: number): JudgementQuestion => {
      let low = 1;
      let high = target * 8;
      while (low < high) {
        const length = Math.floor((low + high) / 2);
        const size = estimateTokensFromText(JSON.stringify({ type: "noul", instructions: "w".repeat(length) }), family);
        if (size < target) {
          low = length + 1;
        } else {
          high = length;
        }
      }
      return { type: "noul", instructions: "w".repeat(low) };
    };
    for (const ref of FULL_ORDER) {
      const provider = providerOf(ref);
      const family = curatedTokenizerFamily(provider, ref.slice(provider.length + 1));
      const ask = async (count: number) => {
        const calls = new Map<string, number>();
        const questions: JudgementQuestions = Object.fromEntries(
          Array.from({ length: count }, (_, i) => [`q${i}`, question(family, 25_000)]),
        );
        await judge({ state: "s", questions }, tenant([provider], [], calls));
        return calls.get(provider) ?? 0;
      };
      expect(await ask(2), `${ref}: 50k`).toBe(1);
      expect(await ask(3), `${ref}: 75k`).toBeGreaterThan(1);
    }
  });
});
