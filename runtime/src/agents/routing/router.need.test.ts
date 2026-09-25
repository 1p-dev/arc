import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../../test/helpers/models.js";
import { MODEL_NEEDS } from "../../catalog/curated-models.js";
import type { EasyConfig } from "../../config/config.js";
import {
  ModelRoutingSchema,
  ROUTING_NEEDS,
  SessionRoutingOverrideSchema,
} from "../../config/zod-schema.model-routing.js";
import { resetLogger, setLoggerOverride } from "../../logging/logger.js";
import { resetModelPicksForTests } from "../model-picks.js";
import { setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import { diagnoseRoutingTable, hasRoutingDiagnosticErrors } from "./diagnostics.js";
import { _routerInternals, collectRoutedModelKeys, flushRouterCaches, resolveRoute } from "./router.js";
import { setModelIgnored, setRoutingDbPathForTests, setSessionRoute, writeRoutingTable } from "./store.js";

/**
 * The need tier: a job that is not the chat itself asks for `fast` or `cheap`
 * and, with no operator rule matching, gets the connected providers' best
 * graded rows, each at its lowest effort rung. Fixture providers throughout
 * ({L7}'s graded ones), so no real model is named.
 */

useFixtureCatalogue();

const FLAGSHIP = fixtureModel("l7-flagship");
const API = FLAGSHIP.provider;
const PLAN = fixtureModel("plan-strong").provider;
const TRIAL = fixtureModel("trial-free").provider;

function connect(...providers: string[]): void {
  for (const id of providers) {
    upsertProvider({ id, type: id, enabled: true, discovery: false }, "operator");
  }
  flushRouterCaches();
  prime();
}

function prime(): void {
  const rows = [API, PLAN, TRIAL].flatMap((provider) =>
    ["l7-flagship", "l7-tiny", "l7-mini", "l7-small", "l7-ungraded", "plan-strong", "plan-quick", "trial-free"].map(
      (id) => `${provider}/${id}`,
    ),
  );
  _routerInternals.primedCatalogForTests = {
    known: new Set(rows),
    capabilities: new Map(),
    contextWindows: new Map(),
    inputs: new Map(),
    firstModelByProvider: new Map([
      [API, "l7-flagship"],
      [PLAN, "plan-strong"],
      [TRIAL, "trial-free"],
    ]),
    signature: "router-need-fixture",
  };
}

function chainOf(route: ReturnType<typeof resolveRoute>): string[] {
  return [...(route.primary ? [`${route.primary.provider}/${route.primary.model}`] : []), ...route.fallbacks];
}

function setup(): void {
  setLoggerOverride({ level: "silent" });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-need-"));
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  setProvidersDbPathForTests(path.join(dir, "providers.db"));
  resetModelPicksForTests();
  flushRouterCaches();
  prime();
}

function teardown(): void {
  setRoutingDbPathForTests(null);
  setProvidersDbPathForTests(null);
  _routerInternals.primedCatalogForTests = null;
  resetModelPicksForTests();
  flushRouterCaches();
  setLoggerOverride(null);
  resetLogger();
}

describe("the need tier", () => {
  beforeEach(setup);
  afterEach(teardown);

  it("answers cheap from the connected providers' graded rows, each carrying its effort, capped at three", () => {
    connect(API, PLAN, TRIAL);
    const route = resolveRoute({ cfg: {}, context: { need: "cheap" } });
    expect(route.source).toBe("need");
    expect(route.primary).toEqual({ provider: PLAN, model: "plan-quick" });
    expect(route.fallbacks).toEqual([`${PLAN}/plan-strong`, `${API}/l7-small`]);
    expect(route.thinking).toMatchObject({ [`${PLAN}/plan-strong`]: "low" });
    expect(route.thinking?.[`${PLAN}/plan-quick`]).toBeUndefined();
  });

  it("answers fast from plan rows first, and never from a provider whose terms rule out unattended work", () => {
    connect(API, PLAN, TRIAL);
    const route = resolveRoute({ cfg: {}, context: { need: "fast" } });
    expect(route.source).toBe("need");
    expect([route.primary && `${route.primary.provider}/${route.primary.model}`, ...route.fallbacks]).toEqual([
      `${PLAN}/plan-quick`,
      `${PLAN}/plan-strong`,
      `${API}/l7-mini`,
    ]);
    expect(route.fallbacks.some((ref) => ref.startsWith(`${TRIAL}/`))).toBe(false);
  });

  it("ranks only connected providers", () => {
    connect(API);
    const route = resolveRoute({ cfg: {}, context: { need: "cheap" } });
    expect(route.primary).toEqual({ provider: API, model: "l7-small" });
    expect(route.fallbacks).toEqual([`${API}/l7-mini`, `${API}/l7-flagship`]);
  });

  it("leaves a run with no need on the ordinary chain", () => {
    connect(API, PLAN);
    const route = resolveRoute({ cfg: {}, context: {} });
    expect(route.source).toBe("platform");
    expect(route.primary).toEqual({ provider: API, model: "l7-flagship" });
  });

  it("gives way to an operator rule that matches the same run", () => {
    connect(API, PLAN);
    writeRoutingTable({
      rules: [{ id: "fold", when: [{ provider: "surface", value: "fold" }], use: { models: [FLAGSHIP.ref] } }],
    });
    flushRouterCaches();
    prime();
    const route = resolveRoute({ cfg: {}, context: { need: "cheap", surface: "fold" } });
    expect(route.source).toBe("rule");
    expect(route.primary).toEqual({ provider: API, model: "l7-flagship" });
  });

  it("leads with the operator's own pick at its own level, and falls through when its provider is not connected", () => {
    connect(API, PLAN);
    const cfg = {
      agents: { defaults: { modelPicks: { cheap: `${API}/l7-flagship[high]` } } },
    } as unknown as EasyConfig;
    const route = resolveRoute({ cfg, context: { need: "cheap" } });
    expect(route.primary).toEqual({ provider: API, model: "l7-flagship" });
    expect(route.thinking?.[`${API}/l7-flagship`]).toBe("high");
    expect(route.fallbacks[0]).toBe(`${PLAN}/plan-quick`);

    const elsewhere = {
      agents: { defaults: { modelPicks: { cheap: "easy-fixture-not-connected/some-model" } } },
    } as unknown as EasyConfig;
    expect(resolveRoute({ cfg: elsewhere, context: { need: "cheap" } }).primary).toEqual({
      provider: PLAN,
      model: "plan-quick",
    });
  });

  it("is not narrowed by the config's model allowlist: a routed pick is not a chat's pin", () => {
    // The allowlist (agents.defaults.models) governs pins and explicit overrides
    // (resolveRunPrimaryRefusal, which #815 moved chat.send onto); the router's tiers
    // never consult it, and the need tier is one of them.
    connect(API, PLAN);
    const cfg = { agents: { defaults: { models: { [FLAGSHIP.ref]: {} } } } } as unknown as EasyConfig;
    expect(resolveRoute({ cfg, context: { need: "cheap" } }).primary).toEqual({ provider: PLAN, model: "plan-quick" });
  });

  it("skips a model the operator told routing to ignore", () => {
    connect(API, PLAN);
    setModelIgnored(`${PLAN}/plan-quick`, true);
    flushRouterCaches();
    prime();
    const route = resolveRoute({ cfg: {}, context: { need: "cheap" } });
    expect(route.primary).toEqual({ provider: PLAN, model: "plan-strong" });
    expect(route.dropped).toBeUndefined();
  });

  it("falls to the ordinary chain when nothing connected can serve the need", () => {
    connect(TRIAL);
    const route = resolveRoute({ cfg: {}, context: { need: "fast" } });
    expect(route.source).toBe("platform");
    expect(route.primary).toEqual({ provider: TRIAL, model: "trial-free" });
  });
});

describe("a { need } routing ref", () => {
  beforeEach(setup);
  afterEach(teardown);

  function table(value: Parameters<typeof writeRoutingTable>[0]): void {
    writeRoutingTable(value);
    flushRouterCaches();
    prime();
  }

  it("gives a matching rule the need's chain, levels included, and leaves other runs alone", () => {
    connect(API, PLAN);
    table({ rules: [{ id: "phone", when: [{ provider: "surface", value: "voice" }], use: { need: "cheap" } }] });
    const route = resolveRoute({ cfg: {}, context: { surface: "voice" } });
    expect(route.source).toBe("rule");
    expect(route.matchedRuleId).toBe("phone");
    expect(chainOf(route)).toEqual(chainOf(resolveRoute({ cfg: {}, context: { need: "cheap" } })));
    expect(route.thinking).toMatchObject({ [`${PLAN}/plan-strong`]: "low" });
    expect(resolveRoute({ cfg: {}, context: {} }).source).toBe("platform");
  });

  it("gives the default chain the need's answer", () => {
    connect(API, PLAN);
    table({ default: { need: "fast" } });
    const route = resolveRoute({ cfg: {}, context: {} });
    expect(route.source).toBe("default");
    expect(chainOf(route)).toEqual([`${PLAN}/plan-quick`, `${PLAN}/plan-strong`, `${API}/l7-mini`]);
  });

  it("follows a provider connected after the table compiled, with no routing write", () => {
    connect(API);
    table({ default: { need: "cheap" } });
    expect(resolveRoute({ cfg: {}, context: {} }).primary).toEqual({ provider: API, model: "l7-small" });
    upsertProvider({ id: PLAN, type: PLAN, enabled: true, discovery: false }, "operator");
    expect(resolveRoute({ cfg: {}, context: {} }).primary).toEqual({ provider: PLAN, model: "plan-quick" });
  });

  it("serves a per-chat route", async () => {
    connect(API, PLAN);
    await setSessionRoute("agent:main:chat-need", { need: "cheap" });
    const route = resolveRoute({ cfg: {}, context: { sessionId: "agent:main:chat-need" } });
    expect(route.source).toBe("session");
    expect(route.primary).toEqual({ provider: PLAN, model: "plan-quick" });
  });

  it("falls to the next tier when nothing connected can serve the need", () => {
    connect(TRIAL);
    table({ rules: [{ id: "phone", when: [{ provider: "surface", value: "voice" }], use: { need: "fast" } }] });
    const route = resolveRoute({ cfg: {}, context: { surface: "voice" } });
    expect(route.source).toBe("platform");
    expect(route.primary).toEqual({ provider: TRIAL, model: "trial-free" });
  });

  it("marks the models it picks as routed", () => {
    connect(API, PLAN);
    table({ default: { need: "cheap" } });
    const keys = collectRoutedModelKeys({});
    expect(keys.has(`${PLAN}/plan-quick`)).toBe(true);
    expect(keys.has(`${API}/l7-small`)).toBe(true);
  });
});

describe("the { need } ref's schema", () => {
  it("names exactly the needs the catalogue ranks", () => {
    expect([...ROUTING_NEEDS].toSorted()).toEqual(MODEL_NEEDS.filter((need) => need !== "default").toSorted());
  });

  it("is accepted by a rule, the default and a per-chat route", () => {
    expect(
      ModelRoutingSchema.safeParse({
        rules: [{ id: "phone", when: [{ provider: "surface", value: "voice" }], use: { need: "fast" } }],
        default: { need: "cheap" },
      }).success,
    ).toBe(true);
    expect(SessionRoutingOverrideSchema.safeParse({ need: "cheap" }).success).toBe(true);
  });

  it("reads as a configured route in the table's diagnostics, never an empty chain", () => {
    const diagnostics = diagnoseRoutingTable({
      rules: [{ id: "phone", when: [{ provider: "surface", value: "voice" }], use: { need: "fast" } }],
      default: { need: "cheap" },
    });
    expect(hasRoutingDiagnosticErrors(diagnostics)).toBe(false);
    expect(diagnostics.map((diagnostic) => diagnostic.code)).not.toContain("empty_model_chain");
  });

  it("refuses a need the catalogue does not rank, and a need beside models", () => {
    for (const use of [{ need: "default" }, { need: "quick" }, { need: "fast", models: [FLAGSHIP.ref] }]) {
      expect(SessionRoutingOverrideSchema.safeParse(use).success).toBe(false);
    }
  });
});

describe("the jobs that ask for a need without saying so", () => {
  beforeEach(setup);
  afterEach(teardown);

  it("give a Fold request, a chat title and a file summary the cheap model", () => {
    connect(API, PLAN);
    const cheap = chainOf(resolveRoute({ cfg: {}, context: { need: "cheap" } }));
    for (const context of [
      { agentId: "passthrough", surface: "fold" },
      { scope: "auto-title" },
      { agentId: "passthrough", scope: "summarise-file" },
    ]) {
      const route = resolveRoute({ cfg: {}, context });
      expect(route.source).toBe("need");
      expect(chainOf(route)).toEqual(cheap);
    }
  });

  it("give search ranking the fast model", () => {
    connect(API, PLAN);
    const route = resolveRoute({ cfg: {}, context: { scope: "search-ranking" } });
    expect(route.source).toBe("need");
    expect(chainOf(route)).toEqual(chainOf(resolveRoute({ cfg: {}, context: { need: "fast" } })));
  });

  it("give way to an operator rule for the search-ranking scope", () => {
    connect(API, PLAN);
    writeRoutingTable({
      rules: [
        { id: "ranker", when: [{ provider: "scope", value: "search-ranking" }], use: { models: [FLAGSHIP.ref] } },
      ],
    });
    flushRouterCaches();
    prime();
    const route = resolveRoute({ cfg: {}, context: { scope: "search-ranking" } });
    expect(route.source).toBe("rule");
    expect(route.matchedRuleId).toBe("ranker");
    expect(chainOf(route)[0]).toBe(FLAGSHIP.ref);
  });

  it("give way to an operator rule for the same job, and to a need the caller names", () => {
    connect(API, PLAN);
    writeRoutingTable({
      rules: [{ id: "fold", when: [{ provider: "surface", value: "fold" }], use: { models: [FLAGSHIP.ref] } }],
    });
    flushRouterCaches();
    prime();
    expect(resolveRoute({ cfg: {}, context: { surface: "fold" } }).source).toBe("rule");
    const fast = resolveRoute({ cfg: {}, context: { scope: "auto-title", need: "fast" } });
    expect(chainOf(fast)).toEqual(chainOf(resolveRoute({ cfg: {}, context: { need: "fast" } })));
  });
});
