import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { realCatalogue } from "../../../test/helpers/models.js";
import { bundledCatalogue, currentCatalogue, replaceCatalogue } from "../../catalog/catalogue-holder.js";
import { curatedModelsForRole } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { RoutingListRef } from "../../config/types.model-routing.js";
import { setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import { _routerInternals, collectRoutedModelKeys, flushRouterCaches, resolveRoute } from "./router.js";
import {
  setModelIgnored,
  setModelNotRoutable,
  setRoutingDbPathForTests,
  setSessionRoute,
  writeRoutingTable,
} from "./store.js";

// Routable model lists, phase 3: a model in the Not routable list is never
// chosen by the default, a role, Auto or a fallback, and still serves when it is
// chosen on purpose: a chat's pin or route, the first model of a rule. Simulate
// reads the same answer, as `dropped` with its reason.

const A = "anthropic/model-a";
const B = "anthropic/model-b";
const C = "openai/model-c";

function freshStore(): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-not-routable-models-"));
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  setProvidersDbPathForTests(path.join(dir, "providers.db"));
  flushRouterCaches();
}

function connect(...ids: string[]): void {
  for (const id of ids) {
    upsertProvider({ id, type: id, enabled: true, discovery: false }, "operator");
  }
}

function chainOf(route: ReturnType<typeof resolveRoute>): string[] {
  return [...(route.primary ? [`${route.primary.provider}/${route.primary.model}`] : []), ...route.fallbacks];
}

afterEach(() => {
  setRoutingDbPathForTests(null);
  setProvidersDbPathForTests(null);
  flushRouterCaches();
});

describe("what the default picks by itself", () => {
  const cfg = {
    models: {
      providers: {
        anthropic: { models: [{ id: "model-a", recommended: true }, { id: "model-b" }] },
        openai: { models: [{ id: "model-c" }] },
      },
    },
  } as unknown as PlayerOneConfig;

  it("leads the implicit default with the provider's next model when its flagship is kept out, and says so", () => {
    freshStore();
    connect("anthropic", "openai");
    expect(chainOf(resolveRoute({ cfg, context: {} }))).toEqual([A, C]);
    setModelNotRoutable(A, true);
    const route = resolveRoute({ cfg, context: {} });
    expect(chainOf(route)).toEqual([B, C]);
    expect(route.dropped).toEqual([{ ref: A, reason: "model_not_routable" }]);
  });

  it("drops a provider whose only model is kept out of the implicit default", () => {
    freshStore();
    connect("anthropic", "openai");
    setModelNotRoutable(C, true);
    const route = resolveRoute({ cfg, context: {} });
    expect(chainOf(route)).toEqual([A]);
    expect(route.dropped).toEqual(expect.arrayContaining([{ ref: C, reason: "model_not_routable" }]));
  });

  it("drops it from a default chain the operator wrote, first row included, and reports the primary", () => {
    freshStore();
    connect("anthropic", "openai");
    writeRoutingTable({ default: { models: [A, B, C] } });
    setModelNotRoutable(A, true);
    const route = resolveRoute({ cfg, context: {} });
    expect(chainOf(route)).toEqual([B, C]);
    expect(route.dropped).toEqual([{ ref: A, reason: "model_not_routable", wasPrimary: true }]);
  });

  it("names no model when every model of the default chain is kept out, rather than falling back to one", () => {
    freshStore();
    connect("anthropic");
    writeRoutingTable({ default: { models: [A] } });
    setModelNotRoutable(A, true);
    // No provider rows to fall back on: the collapsed chain leaves the route with no model.
    const route = resolveRoute({ cfg: {}, context: {} });
    expect(route.primary).toBeUndefined();
    expect(route.dropped?.some((row) => row.reason === "model_not_routable")).toBe(true);
  });

  it("is not the ignore: an ignored model stays a hard block with its own reason", () => {
    freshStore();
    connect("anthropic");
    writeRoutingTable({ default: { models: [A, B] } });
    setModelIgnored(A, true);
    setModelNotRoutable(B, true);
    const route = resolveRoute({ cfg, context: {} });
    expect(route.dropped).toEqual(
      expect.arrayContaining([
        { ref: A, reason: "operator_ignored", wasPrimary: true },
        expect.objectContaining({ ref: B, reason: "model_not_routable" }),
      ]),
    );
  });
});

describe("a rule the operator wrote", () => {
  const rule = (use: RoutingListRef) => ({
    rules: [{ id: "agent-nova", when: [{ provider: "agent", value: "nova" }], use }],
    default: { models: [B] },
  });

  it("keeps a model kept out as the rule's first model (a choice on purpose) and drops it as a fallback", () => {
    freshStore();
    connect("anthropic", "openai");
    setModelNotRoutable(A, true);
    setModelNotRoutable(C, true);
    writeRoutingTable(rule({ models: [A, B, C] }));
    const route = resolveRoute({ cfg: {}, context: { agentId: "nova" } });
    expect(route.source).toBe("rule");
    expect(chainOf(route)).toEqual([A, B]);
    expect(route.dropped).toEqual([{ ref: C, reason: "model_not_routable" }]);
  });

  it("passes over a leading model kept out when the rule is an Auto pick: Auto chooses by itself", () => {
    freshStore();
    connect("anthropic");
    setModelNotRoutable(A, true);
    writeRoutingTable(rule({ auto: true, models: [A, B] }));
    const route = resolveRoute({ cfg: {}, context: { agentId: "nova" } });
    expect(chainOf(route)).toEqual([B]);
    expect(route.dropped).toEqual([{ ref: A, reason: "model_not_routable", wasPrimary: true }]);
  });

  it("passes over a role's models kept out, since a role is the catalogue's pick and not the operator's", () => {
    freshStore();
    // The core chat providers connected (an extension-backed one serves only while its plugin is loaded), so the
    // role's list is its rows on them, in catalogue order.
    const core = ["anthropic", "openai", "openai-codex"];
    connect(...core);
    const coders = curatedModelsForRole("coding").filter((ref) => core.includes(ref.split("/")[0] ?? ""));
    writeRoutingTable({
      rules: [{ id: "coding-role", when: [{ provider: "scope", value: "coding" }], use: { role: "coding" } }],
      default: { models: [B] },
    });
    expect(chainOf(resolveRoute({ cfg: {}, context: { scope: "coding" } }))).toEqual(coders);
    setModelNotRoutable(coders[0], true);
    const route = resolveRoute({ cfg: {}, context: { scope: "coding" } });
    expect(chainOf(route)).toEqual(coders.slice(1));
    expect(route.dropped).toEqual([{ ref: coders[0], reason: "model_not_routable", wasPrimary: true }]);
  });

  it("passes over the built-in capability fallback's models kept out", () => {
    freshStore();
    // The core chat providers connected (an extension-backed one serves only while its plugin is loaded), so the
    // role's list is its rows on them, in catalogue order.
    const core = ["anthropic", "openai", "openai-codex"];
    connect(...core);
    const coders = curatedModelsForRole("coding").filter((ref) => core.includes(ref.split("/")[0] ?? ""));
    setModelNotRoutable(coders[0], true);
    const route = resolveRoute({ cfg: {}, context: { scope: "coding" } });
    expect(route.source).toBe("capability");
    expect(chainOf(route)).toEqual(coders.slice(1));
  });
});

describe("only the first entry the operator wrote is a choice on purpose", () => {
  it("does not keep a fallback that became the leading row because the written first entry was dropped", () => {
    freshStore();
    connect("anthropic", "openai");
    setModelIgnored(A, true);
    setModelNotRoutable(B, true);
    writeRoutingTable({
      rules: [{ id: "agent-nova", when: [{ provider: "agent", value: "nova" }], use: { models: [A, B, C] } }],
      default: { models: [C] },
    });
    const route = resolveRoute({ cfg: {}, context: { agentId: "nova" } });
    expect(chainOf(route)).toEqual([C]);
    expect(route.dropped).toEqual(
      expect.arrayContaining([
        { ref: A, reason: "operator_ignored", wasPrimary: true },
        expect.objectContaining({ ref: B, reason: "model_not_routable" }),
      ]),
    );
  });
});

describe("a provider known only to the catalogue", () => {
  it("leads with its next ranked model when the flagship is kept out, not with nothing", () => {
    freshStore();
    connect("anthropic");
    _routerInternals.primedCatalogForTests = {
      known: new Set([A, B]),
      capabilities: new Map(),
      contextWindows: new Map(),
      firstModelByProvider: new Map([["anthropic", "model-a"]]),
      rankedModelsByProvider: new Map([["anthropic", ["model-a", "model-b"]]]),
      signature: "ranked-fixture",
    };
    try {
      expect(chainOf(resolveRoute({ cfg: {}, context: {} }))).toEqual([A]);
      setModelNotRoutable(A, true);
      expect(chainOf(resolveRoute({ cfg: {}, context: {} }))).toEqual([B]);
    } finally {
      _routerInternals.primedCatalogForTests = null;
    }
  });
});

describe("a choice on purpose still serves", () => {
  it("runs a chat's own route the operator set on a model kept out", async () => {
    freshStore();
    writeRoutingTable({ default: { models: [B] } });
    setModelNotRoutable(A, true);
    await setSessionRoute("agent:main:chat-1", { models: [A] }, "operator");
    const route = resolveRoute({ cfg: {}, context: { agentId: "main", sessionId: "agent:main:chat-1" } });
    expect(route.source).toBe("session");
    expect(chainOf(route)).toEqual([A]);
    expect(route.dropped).toBeUndefined();
  });
});

describe("the picker's reachability (routed)", () => {
  it("does not count a model kept out as reached by an automatic choice, except as a rule's first model", () => {
    freshStore();
    setModelNotRoutable(A, true);
    setModelNotRoutable(C, true);
    writeRoutingTable({
      rules: [{ id: "agent-nova", when: [{ provider: "agent", value: "nova" }], use: { models: [A, B, C] } }],
      default: { models: [B, C] },
    });
    const routed = collectRoutedModelKeys({});
    expect(routed.has(A)).toBe(true);
    expect(routed.has(B)).toBe(true);
    expect(routed.has(C)).toBe(false);
  });
});

describe("manualOnly catalogue rows", () => {
  it("excludes manualOnly rows from implicit defaults while keeping explicit selection under controls", async () => {
    freshStore();
    connect("anthropic");
    const MANUAL = "anthropic/model-manual";
    _routerInternals.primedCatalogForTests = {
      known: new Set([A, B, MANUAL]),
      capabilities: new Map<string, Record<string, "native">>([
        [A, { agentic: "native" }],
        [B, { agentic: "native" }],
        [MANUAL, { agentic: "native", coding: "native", reasoning: "native" }],
      ]),
      contextWindows: new Map(),
      firstModelByProvider: new Map([["anthropic", "model-a"]]),
      rankedModelsByProvider: new Map([["anthropic", ["model-a", "model-b"]]]),
      manualOnlyKeys: new Set([MANUAL]),
      signature: "manual-only-fixture",
    };
    const cfgWithManual: PlayerOneConfig = {
      models: {
        providers: {
          anthropic: {
            baseUrl: "https://api.anthropic.com",
            models: [
              {
                id: "model-manual",
                name: "Manual",
                reasoning: true,
                input: ["text"],
                cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 10 },
                contextWindow: 1000000,
                maxTokens: 128000,
              },
              {
                id: "model-b",
                name: "Model B",
                reasoning: true,
                input: ["text"],
                cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 4 },
                contextWindow: 1000000,
                maxTokens: 128000,
              },
            ],
          },
        },
      },
    };
    try {
      // Implicit default never picks the manualOnly row, even if it leads configured models or the flagship is blocked.
      expect(chainOf(resolveRoute({ cfg: cfgWithManual, context: {} }))).toEqual([B]);
      setModelNotRoutable(A, true);
      expect(chainOf(resolveRoute({ cfg: {}, context: {} }))).toEqual([B]);
      setModelNotRoutable(B, true);
      expect(chainOf(resolveRoute({ cfg: {}, context: {} }))).not.toContain(MANUAL);

      // Explicit selection still routes to the manualOnly model and remains subject to operator controls.
      await setSessionRoute("agent:main:chat-manual", { models: [MANUAL] }, "operator");
      const explicit = resolveRoute({ cfg: {}, context: { agentId: "main", sessionId: "agent:main:chat-manual" } });
      expect(explicit.source).toBe("session");
      expect(chainOf(explicit)).toEqual([MANUAL]);

      setModelIgnored(MANUAL, true);
      const ignored = resolveRoute({ cfg: {}, context: { agentId: "main", sessionId: "agent:main:chat-manual" } });
      expect(chainOf(ignored)).not.toContain(MANUAL);
    } finally {
      _routerInternals.primedCatalogForTests = null;
    }
  });

  it("skips curated manualOnly rows, otherIds aliases, and configured manualOnly flags when unprimed", () => {
    freshStore();
    connect("openai");
    _routerInternals.primedCatalogForTests = null;
    // The real manualOnly row (GPT-6.3 Astra) carries no otherIds; give it one in a copy of the catalogue so the alias
    // path stays tested (Claude Opus 4.6's `opus-4.6` was the real one until catalogue revision 236 retired it).
    const manualRow = realCatalogue.where(
      "a manualOnly row on openai",
      (row) => row.provider === "openai" && row.manualOnly === true,
    );
    const alias = `${manualRow.id}-alias-test`;
    const base = currentCatalogue();
    replaceCatalogue({
      ...base,
      providers: base.providers.map((provider) =>
        provider.id === "openai"
          ? {
              ...provider,
              models: provider.models.map((row) =>
                row.id === manualRow.id ? { ...row, otherIds: [...(row.otherIds ?? []), alias] } : row,
              ),
            }
          : provider,
      ),
    });
    flushRouterCaches();
    try {
      const baseModel = {
        reasoning: true,
        input: ["text"] as Array<"text">,
        cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 10 },
        contextWindow: 1000000,
        maxTokens: 128000,
      };
      const cfg = {
        models: {
          providers: {
            openai: {
              baseUrl: "https://api.openai.com/v1",
              models: [
                { id: manualRow.id, name: "Manual row", ...baseModel },
                { id: alias, name: "Manual row alias", ...baseModel },
                { id: "custom-manual", name: "Custom Manual", manualOnly: true, ...baseModel },
                { id: "model-b", name: "Model B", ...baseModel },
              ],
            },
          },
        },
      } as unknown as PlayerOneConfig;
      expect(chainOf(resolveRoute({ cfg, context: {} }))).toEqual(["openai/model-b"]);

      const onlyManualCfg = {
        models: {
          providers: {
            openai: {
              baseUrl: "https://api.openai.com/v1",
              models: [
                { id: manualRow.id, name: "Manual row", ...baseModel },
                { id: alias, name: "Manual row alias", ...baseModel },
                { id: "custom-manual", name: "Custom Manual", manualOnly: true, ...baseModel },
              ],
            },
          },
        },
      } as unknown as PlayerOneConfig;
      expect(chainOf(resolveRoute({ cfg: onlyManualCfg, context: {} }))).toEqual([]);
      // The alias alone, without its row beside it, is still kept out.
      const aliasOnlyCfg = {
        models: {
          providers: { openai: { baseUrl: "https://api.openai.com/v1", models: [{ id: alias, ...baseModel }] } },
        },
      } as unknown as PlayerOneConfig;
      expect(chainOf(resolveRoute({ cfg: aliasOnlyCfg, context: {} }))).toEqual([]);
    } finally {
      replaceCatalogue(bundledCatalogue());
      flushRouterCaches();
    }
  });
});
