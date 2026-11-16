import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadFixtureCatalogue, realCatalogue } from "../../test/helpers/models.js";
import { getKnownProvider, knownProvidersWithoutPlugin } from "../agents/providers/known-providers.js";
import { isKnownRole, type ModelRole as RoutingRole } from "../agents/routing/roles.js";
import { JUDGEMENT_API_MIN_RUNTIME, readProviderFile } from "./catalogue-format.js";
import { catalogueSourceDir, currentCatalogue, readCatalogueSources, replaceCatalogue } from "./catalogue-holder.js";
import {
  CURATED,
  curatedJudgementChain,
  curatedJudgementFallbackChain,
  curatedJudgementModelIdsForProvider,
  curatedJudgementOfferedModelIdsForProvider,
  curatedJudgementLimits,
  curatedJudgementOptInRefs,
  curatedJudgementWire,
  type ModelRole as CatalogueRole,
} from "./curated-models.js";

// The role vocabulary exists twice: agents/routing/roles.ts owns it, and the
// catalogue keeps a dependency-free copy because it is re-exported through the
// plugin SDK. Adding `judgement` to one and not the other compiled in one
// direction only, so this pins them as the SAME union at type-check time.
type SameRoles = [CatalogueRole] extends [RoutingRole] ? ([RoutingRole] extends [CatalogueRole] ? true : never) : never;
const roleVocabulariesMatch: SameRoles = true;

const judgementRows = Object.values(CURATED)
  .flat()
  .filter((row) => row.capabilities?.judgement === "native");

describe("judgment models in the curated catalogue", () => {
  it("knows judgement as a role, in both copies of the vocabulary", () => {
    expect(isKnownRole("judgement")).toBe(true);
    expect(roleVocabulariesMatch).toBe(true);
  });

  it("offers at least one judgment row, and every one of them can never chat", () => {
    expect(judgementRows.length).toBeGreaterThan(0);
    for (const row of judgementRows) {
      const ref = `${row.provider}/${row.id}`;
      // No `api` is what keeps a row out of the chat dispatch registry; the two
      // grades are what keep it out of every chat picker and routing default.
      expect(row.api, `${ref} must not be chat-dispatchable`).toBeUndefined();
      expect(row.capabilities?.chat, ref).toBe("unsupported");
      expect(row.capabilities?.["tool-use"], ref).toBe("unsupported");
      expect(row.capabilities?.agentic, ref).toBe("limited");
      expect(row.recommended, `${ref} must never lead an implicit routing default`).not.toBe(true);
    }
  });

  it("names a pinned version, never a moving alias", () => {
    // Customers tune thresholds against one model. `jev-latest` and
    // `jev-preview` move under them, so a curated row is always a version.
    for (const row of judgementRows) {
      expect(row.id).not.toMatch(/latest|preview/);
    }
  });

  it("yields one judgment model per provider, in catalogue group order", () => {
    const chain = curatedJudgementChain();
    expect(chain.length).toBeGreaterThan(0);
    const providers = chain.map((ref) => ref.slice(0, ref.indexOf("/")));
    expect(new Set(providers).size).toBe(providers.length);
    const groupOrder = Object.values(CURATED)
      .map((rows) => rows[0]?.provider)
      .filter((provider): provider is string => Boolean(provider));
    expect(providers).toEqual(providers.slice().toSorted((a, b) => groupOrder.indexOf(a) - groupOrder.indexOf(b)));
  });

  it("lists a provider's judgment ids from the catalogue, so an adapter never keeps its own copy", () => {
    for (const provider of new Set(judgementRows.map((row) => row.provider))) {
      expect(curatedJudgementModelIdsForProvider(provider)).toEqual(
        judgementRows.filter((row) => row.provider === provider).map((row) => row.id),
      );
    }
    const withoutJudgement = realCatalogue.providers().find((id) => !judgementRows.some((row) => row.provider === id));
    expect(withoutJudgement).toBeDefined();
    expect(curatedJudgementModelIdsForProvider(withoutJudgement ?? "")).toEqual([]);
  });

  it("offers rows graded judgement-limited as opt-ins, kept out of the chain and the ids search ranking trusts", () => {
    const limited = Object.values(CURATED)
      .flat()
      .filter((row) => row.capabilities?.judgement === "limited");
    expect(limited.length).toBeGreaterThan(0);
    expect(curatedJudgementOptInRefs()).toEqual(limited.map((row) => `${row.provider}/${row.id}`));
    for (const row of limited) {
      const ref = `${row.provider}/${row.id}`;
      // Either a chat model that can also judge (it stays dispatchable to chat, since its id is shared with the chat
      // row), or a gateway's decision model, which never chats: a key connected for chat must not start judging.
      if (row.api === undefined) {
        expect(row.capabilities?.chat, `${ref} is a decision model`).toBe("unsupported");
        expect(row.capabilities?.["tool-use"], ref).toBe("unsupported");
      }
      expect(curatedJudgementChain(), ref).not.toContain(ref);
      // Search ranking treats an id in this list as a judgement model, so an opt-in must not be in it.
      expect(curatedJudgementModelIdsForProvider(row.provider), ref).not.toContain(row.id);
      expect(curatedJudgementOfferedModelIdsForProvider(row.provider), ref).toContain(row.id);
    }
  });

  it("lists a plugin-less judgment provider for the agent providers tool, once", () => {
    // `providers.available` is built from provider plugins and the agent tool
    // refuses any id missing from it. TypeSafe is runtime-native, so without
    // this row "add my TypeSafe key" in chat answers unknown_provider.
    expect(knownProvidersWithoutPlugin(new Set())).toContainEqual({
      id: "typesafe",
      label: "TypeSafe",
      authKinds: ["api_key"],
      connectableByAgent: true,
      baseUrl: "https://api.typesafe.ai/v1",
    });
    // A plugin that already listed the id wins: never listed twice.
    expect(knownProvidersWithoutPlugin(new Set(["typesafe"])).map((row) => row.id)).not.toContain("typesafe");
    // Providers that have plugins declare nothing here and are never invented.
    expect(knownProvidersWithoutPlugin(new Set()).map((row) => row.id)).not.toContain("anthropic");
  });

  it("offers Vercel AI Gateway's decision models only as opt-ins, Jev pinned to the version TypeSafe's row pins", () => {
    const vercel = curatedJudgementOfferedModelIdsForProvider("vercel-ai-gateway");
    expect(vercel).toEqual(
      expect.arrayContaining([
        "typesafe-ai/jev-1.13.0",
        "microsoft/microsoft-decision-1",
        "perplexity/pplx-decider-v1.2",
        "openai/gpt-6-luna-decisions",
      ]),
    );
    expect(curatedJudgementChain().some((ref) => ref.startsWith("vercel-ai-gateway/"))).toBe(false);
    expect(curatedJudgementModelIdsForProvider("vercel-ai-gateway")).toEqual([]);
    const typesafe = curatedJudgementModelIdsForProvider("typesafe");
    expect(vercel.filter((id) => id.startsWith("typesafe-ai/")).map((id) => id.slice("typesafe-ai/".length))).toEqual(
      typesafe,
    );
  });

  it("offers OpenRouter's decision models only as ranked opt-ins, behind the fallbacks that came before", () => {
    const rows = Object.values(CURATED)
      .flat()
      .filter((row) => row.provider === "openrouter" && row.capabilities?.judgement === "limited");
    expect(rows.map((row) => row.id)).toEqual([
      "typesafe/jev-1.13",
      "microsoft/microsoft-decision-1",
      "perplexity/pplx-decider-v1.2",
      "openai/gpt-6-luna-decisions",
      "google/gemini-decision-1",
    ]);
    for (const row of rows) {
      // Display-only specialists: no chat api, never the lead, and ranked so a key moves no existing judge.
      expect(row.api, row.id).toBeUndefined();
      expect(row.judgementFallbackRank, row.id).toBe(1);
      expect(row.recommended, row.id).not.toBe(true);
    }
    expect(curatedJudgementChain().some((ref) => ref.startsWith("openrouter/"))).toBe(false);
    expect(curatedJudgementModelIdsForProvider("openrouter")).toEqual([]);
    // It joins the fallbacks through its first row (Jev), after every unranked provider and before Google's rank.
    const fallbacks = curatedJudgementFallbackChain();
    expect(fallbacks.at(-2)).toBe("openrouter/typesafe/jev-1.13");
    expect(fallbacks.filter((ref) => ref.startsWith("openrouter/"))).toHaveLength(1);
    // Jev is the version TypeSafe's own row pins.
    expect(curatedJudgementModelIdsForProvider("typesafe")[0]?.startsWith("jev-1.13")).toBe(true);
  });

  it("holds OpenRouter's decision models to the release that has the adapter that calls them", () => {
    // An older runtime has no openrouter adapter, so it would list models the judge cannot call.
    const { files } = readCatalogueSources(catalogueSourceDir());
    const idsAt = (runtimeVersion: string) => {
      const read = readProviderFile(files.get("openrouter"), { provider: "openrouter", runtimeVersion });
      expect(read.ok, runtimeVersion).toBe(true);
      return read.ok
        ? read.value.models.filter((row) => row.capabilities?.judgement === "limited").map((row) => row.id)
        : [];
    };
    expect(idsAt("4.0.24")).toEqual([]);
    expect(idsAt("4.0.25")).toHaveLength(5);
    expect(idsAt("0.0.0")).toHaveLength(5);
  });

  it("offers Google's Gemini Decision only as an opt-in behind every other fallback, and only to the release with its adapter", () => {
    const rows = Object.values(CURATED)
      .flat()
      .filter((row) => row.provider === "google" && row.capabilities?.judgement === "limited");
    expect(rows.map((row) => row.id)).toEqual(["gemini-decision-1"]);
    const [row] = rows;
    // A display-only decision model: no chat api, never the lead, and ranked past OpenRouter's so a Google key moves
    // no existing judge, whatever place the index gives Google.
    expect(row.api).toBeUndefined();
    expect(row.recommended).not.toBe(true);
    expect(row.capabilities?.chat).toBe("unsupported");
    expect(row.judgementFallbackRank).toBe(2);
    expect(curatedJudgementChain().some((ref) => ref.startsWith("google/"))).toBe(false);
    expect(curatedJudgementModelIdsForProvider("google")).toEqual([]);
    expect(curatedJudgementOfferedModelIdsForProvider("google")).toEqual(["gemini-decision-1"]);
    expect(curatedJudgementFallbackChain().at(-1)).toBe("google/gemini-decision-1");
    // Google's own prices and limits, as its pricing and model pages state them.
    expect(row.cost).toMatchObject({ input: 0.1, output: 0 });
    expect(row.contextWindow).toBe(262144);
    // The judge's Google adapter ships in 4.0.25, so an older runtime must not list the row.
    const { files } = readCatalogueSources(catalogueSourceDir());
    const idsAt = (runtimeVersion: string) => {
      const read = readProviderFile(files.get("google"), { provider: "google", runtimeVersion });
      expect(read.ok, runtimeVersion).toBe(true);
      return read.ok
        ? read.value.models.filter((model) => model.capabilities?.judgement === "limited").map((model) => model.id)
        : [];
    };
    expect(idsAt("4.0.24")).toEqual([]);
    expect(idsAt("4.0.25")).toEqual(["gemini-decision-1"]);
  });

  it("offers Gemini Decision through Vercel AI Gateway after Jev, for the release that has Vercel's adapter", () => {
    const vercel = curatedJudgementOfferedModelIdsForProvider("vercel-ai-gateway");
    expect(vercel.at(-1)).toBe("google/gemini-decision-1");
    // Jev stays Vercel's fallback model: the new row is behind it in the file.
    expect(curatedJudgementFallbackChain()).toContain("vercel-ai-gateway/typesafe-ai/jev-1.13.0");
    const { files } = readCatalogueSources(catalogueSourceDir());
    const idsAt = (runtimeVersion: string) => {
      const read = readProviderFile(files.get("vercel-ai-gateway"), { provider: "vercel-ai-gateway", runtimeVersion });
      return read.ok ? read.value.models.map((model) => model.id) : [];
    };
    expect(idsAt("4.0.23")).not.toContain("google/gemini-decision-1");
    expect(idsAt("4.0.24")).toContain("google/gemini-decision-1");
  });

  it("names, for every provider with decision rows, the wire they speak", () => {
    const decisionProviders = [
      ...new Set(
        Object.values(CURATED)
          .flat()
          .filter((row) => row.capabilities?.judgement === "native" || row.capabilities?.judgement === "limited")
          .map((row) => row.provider),
      ),
    ];
    expect(decisionProviders.toSorted()).toEqual(["google", "openai", "openrouter", "typesafe", "vercel-ai-gateway"]);
    const wires = Object.fromEntries(decisionProviders.map((provider) => [provider, curatedJudgementWire(provider)]));
    expect(wires).toEqual({
      typesafe: { api: "typesafe-decisions" },
      openai: { api: "openai-decisions" },
      "vercel-ai-gateway": { api: "openai-decisions", path: "/v1/decisions" },
      openrouter: { api: "typesafe-decisions", path: "/api/alpha/decisions" },
      google: { api: "google-decisions" },
    });
    // A provider with no decision rows names no wire.
    expect(curatedJudgementWire("anthropic")).toBeUndefined();
  });

  it("gates every decision provider that only judgementApi makes callable to the first release that reads it", () => {
    // A runtime just before JUDGEMENT_API_MIN_RUNTIME calls only the providers its own code had adapters for, so only
    // their decision rows may reach it: a new provider's rows carry minRuntimeVersion (catalogue-format.ts).
    const [major, minor, patch] = JUDGEMENT_API_MIN_RUNTIME.split(".").map(Number);
    const before = `${major}.${minor}.${patch - 1}`;
    const { index, files } = readCatalogueSources(catalogueSourceDir());
    const listedBefore = index.providers.filter((provider) => {
      const read = readProviderFile(files.get(provider), { provider, runtimeVersion: before });
      expect(read.ok, provider).toBe(true);
      return (
        read.ok &&
        read.value.models.some(
          (row) => row.capabilities?.judgement === "native" || row.capabilities?.judgement === "limited",
        )
      );
    });
    expect(listedBefore.toSorted()).toEqual(["openai", "typesafe", "vercel-ai-gateway"]);
  });

  it("states Jev's limits on TypeSafe's row, and none on a row that leaves the judge its default", () => {
    expect(curatedJudgementLimits("typesafe", "jev-1.13.0")).toEqual({
      maxQuestionInputTokens: 32_000,
      maxRequestInputTokens: 64_000,
    });
    expect(curatedJudgementLimits("openai", "gpt-6-luna")).toBeUndefined();
    expect(curatedJudgementLimits("acme-decide", "decider-1")).toBeUndefined();
  });

  it("connects every judgment provider as a curated built-in with discovery off", () => {
    // TypeSafe's GET /v1/models lists the moving aliases only, so a live scan
    // would replace the pinned row with exactly the ids we refuse to curate.
    for (const provider of new Set(judgementRows.map((row) => row.provider))) {
      const known = getKnownProvider(provider);
      expect(known, `${provider} needs a KNOWN_PROVIDERS entry to be connectable`).toBeDefined();
      expect(known?.curated).toBe(true);
    }
  });
});

describe("the judge's fallback order", () => {
  let restore: (() => void) | undefined;
  let dir: string | undefined;
  afterEach(() => {
    restore?.();
    restore = undefined;
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
      dir = undefined;
    }
  });

  const decider = (id: string, capabilities: Record<string, string>, extra: Record<string, unknown> = {}) => ({
    id,
    name: `Fixture ${id}`,
    reasoning: false,
    input: ["text"],
    contextWindow: 32_000,
    cost: { input: 0.04, output: 0, cacheRead: 0, cacheWrite: 0 },
    tokenizerFamily: "fixture-decider",
    capabilities: {
      agentic: "limited",
      vision: "unsupported",
      chat: "unsupported",
      "tool-use": "unsupported",
      ...capabilities,
    },
    effort: { levels: ["off"], native: "off", default: "off" },
    ...extra,
  });

  /** Installs a catalogue of display-only decision providers, in the order given, and returns their ids. */
  function install(providers: Record<string, unknown[]>): void {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "judgement-rank-"));
    const ids = Object.keys(providers);
    fs.writeFileSync(
      path.join(dir, "index.jsonc"),
      JSON.stringify({ schemaVersion: 1, revision: 1, news: null, providers: ids }),
    );
    for (const [id, models] of Object.entries(providers)) {
      fs.writeFileSync(
        path.join(dir, `${id}.jsonc`),
        JSON.stringify({
          provider: id,
          judgementApi: "openai-decisions",
          models,
          superseded: {},
          removed: [],
          disabled: [],
        }),
      );
    }
    restore = (
      (previous) => () =>
        replaceCatalogue(previous)
    )(currentCatalogue());
    replaceCatalogue(loadFixtureCatalogue(dir));
  }

  const limited = { judgement: "limited" };

  it("takes the fallback providers in catalogue order, then those with a rank, lowest rank first", () => {
    install({
      "fixture-a": [decider("a1", limited, { judgementFallbackRank: 2 })],
      "fixture-b": [decider("b1", limited)],
      "fixture-c": [decider("c1", limited, { judgementFallbackRank: 1 })],
      "fixture-d": [decider("d1", limited)],
      "fixture-e": [decider("e1", limited, { judgementFallbackRank: 1 })],
    });
    // Unranked providers keep the index's order and lead; ranked ones follow by rank, then by the index's order.
    expect(curatedJudgementFallbackChain()).toEqual([
      "fixture-b/b1",
      "fixture-d/d1",
      "fixture-c/c1",
      "fixture-e/e1",
      "fixture-a/a1",
    ]);
  });

  it("reads a provider's rank from its first limited row, and leaves a native provider to the lead chain", () => {
    install({
      "fixture-a": [decider("a1", limited), decider("a2", limited, { judgementFallbackRank: 1 })],
      "fixture-b": [decider("b0", { judgement: "native" }), decider("b1", limited, { judgementFallbackRank: 1 })],
      "fixture-c": [decider("c1", limited, { judgementFallbackRank: 1 })],
    });
    expect(curatedJudgementChain()).toEqual(["fixture-b/b0"]);
    expect(curatedJudgementFallbackChain()).toEqual(["fixture-a/a1", "fixture-c/c1"]);
  });
});
