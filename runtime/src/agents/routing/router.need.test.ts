import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../../test/helpers/models.js";
import { MODEL_NEEDS } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import {
  ModelRoutingSchema,
  ROUTING_NEEDS,
  SessionRoutingOverrideSchema,
} from "../../config/zod-schema.model-routing.js";
import { resetLogger, setLoggerOverride } from "../../logging/logger.js";
import { resetModelPicksForTests } from "../model-picks.js";
import { setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import { diagnoseRoutingTable, hasRoutingDiagnosticErrors } from "./diagnostics.js";
import { writeAccountPool } from "./pools-store.js";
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

  it("answers from the account's own graded rows, each carrying its effort, capped at three", () => {
    connect(API, PLAN, TRIAL);
    // The job's account is the provider of the route it gets without its need: here the implicit default's.
    expect(resolveRoute({ cfg: {}, context: {} }).primary?.provider).toBe(API);
    const route = resolveRoute({ cfg: {}, context: { need: "cheap" } });
    expect(route.source).toBe("need");
    expect(chainOf(route)).toEqual([`${API}/l7-small`, `${API}/l7-mini`, `${API}/l7-flagship`]);
    expect(route.thinking).toMatchObject({ [`${API}/l7-mini`]: "low", [`${API}/l7-flagship`]: "low" });
    expect(route.needPick).toEqual({ account: { provider: API }, source: "catalogue" });
  });

  it("stays on the account the job names, and never moves to another provider", () => {
    connect(API, PLAN, TRIAL);
    const cheap = resolveRoute({ cfg: {}, context: { need: "cheap", account: { provider: PLAN } } });
    expect(chainOf(cheap)).toEqual([`${PLAN}/plan-quick`, `${PLAN}/plan-strong`]);
    expect(cheap.thinking).toMatchObject({ [`${PLAN}/plan-strong`]: "low" });
    const fast = resolveRoute({ cfg: {}, context: { need: "fast", account: { provider: API } } });
    // l7-small has no effort control and power 3: under fast's floor.
    expect(chainOf(fast)).toEqual([`${API}/l7-mini`, `${API}/l7-flagship`]);
    expect(chainOf(fast).some((ref) => !ref.startsWith(`${API}/`))).toBe(false);
  });

  it("says a job's account is not connected, with others connected and with none (one path, every pool)", () => {
    for (const connected of [[API], []]) {
      setup();
      if (connected.length > 0) {
        connect(...connected);
      }
      const route = resolveRoute({ cfg: {}, context: { need: "cheap", account: { provider: PLAN } } });
      expect(route.primary, String(connected)).toBeUndefined();
      expect(route.refused?.reason, String(connected)).toBe(`${PLAN} is not connected`);
      expect(route.refused?.provider, String(connected)).toBe(PLAN);
    }
  });

  it("says a connected account has no account in a named pool that leaves it out, not that it is not connected", () => {
    connect(API, PLAN);
    writeAccountPool({
      id: "client-b",
      name: "Client B",
      isDefault: false,
      accountOrder: [`${API}:work`],
      strategy: { kind: "inherit" },
    });
    const route = resolveRoute({
      cfg: {},
      context: { need: "cheap", account: { provider: PLAN }, poolId: "client-b", sessionPoolAssignedBy: "operator" },
    });
    expect(route.primary).toBeUndefined();
    expect(route.refused?.reason).toBe(`${PLAN} has no account in Client B`);
  });

  it("carries the account's auth profile, so the job runs on the chat's own credential", () => {
    connect(API);
    const route = resolveRoute({
      cfg: {},
      context: { need: "cheap", account: { provider: API, profileId: "api:work" } },
    });
    expect(route.authProfile).toBe("api:work");
    expect(route.needPick?.account).toEqual({ provider: API, profileId: "api:work" });
  });

  it("runs an attended job on its chat's own model when the account's terms rule out background use", () => {
    connect(API, TRIAL);
    const route = resolveRoute({
      cfg: {},
      context: { scope: "auto-title", account: { provider: TRIAL, model: "trial-free" } },
    });
    expect(route.source).toBe("need");
    expect(chainOf(route)).toEqual([`${TRIAL}/trial-free`]);
    expect(route.needPick?.source).toBe("session-model");
    expect(route.needPick?.fellBack).toContain("terms don't allow background use");
  });

  it("gives an unattended job on such an account no model and the reason, never another account", () => {
    connect(API, TRIAL);
    const fold = resolveRoute({
      cfg: {},
      context: { agentId: "passthrough", surface: "fold", account: { provider: TRIAL, model: "trial-free" } },
    });
    expect(fold.primary).toBeUndefined();
    expect(fold.refused?.message).toBe(
      "This account's terms don't allow background use, so Fold has no model. Add a routing rule for Fold to choose one.",
    );
  });

  it("reads an unattended job's account from its own route when it names none", () => {
    connect(TRIAL);
    const fold = resolveRoute({ cfg: {}, context: { surface: "fold" } });
    expect(fold.refused?.provider).toBe(TRIAL);
    expect(resolveRoute({ cfg: {}, context: { need: "fast", attended: false } }).refused).toBeDefined();
    // An attended one runs on that route's own model.
    const title = resolveRoute({ cfg: {}, context: { scope: "auto-title" } });
    expect(title.primary).toEqual({ provider: TRIAL, model: "trial-free" });
    expect(title.needPick?.source).toBe("session-model");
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

  it("leads with the operator's own pick at its own level, from any account, and falls through when its provider is not connected", () => {
    connect(API, PLAN);
    const cfg = {
      agents: { defaults: { modelPicks: { cheap: `${PLAN}/plan-strong[high]` } } },
    } as unknown as PlayerOneConfig;
    const route = resolveRoute({ cfg, context: { need: "cheap" } });
    expect(route.primary).toEqual({ provider: PLAN, model: "plan-strong" });
    expect(route.thinking?.[`${PLAN}/plan-strong`]).toBe("high");
    // Its fallbacks are the job's own account's ranking.
    expect(route.fallbacks).toEqual([`${API}/l7-small`, `${API}/l7-mini`]);
    expect(route.needPick?.source).toBe("modelPicks");

    const elsewhere = {
      agents: { defaults: { modelPicks: { cheap: "player-one-fixture-not-connected/some-model" } } },
    } as unknown as PlayerOneConfig;
    expect(resolveRoute({ cfg: elsewhere, context: { need: "cheap" } }).primary).toEqual({
      provider: API,
      model: "l7-small",
    });
  });

  it("is not narrowed by the config's model allowlist: a routed pick is not a chat's pin", () => {
    // The allowlist (agents.defaults.models) governs pins and explicit overrides
    // (resolveRunPrimaryRefusal, which #815 moved chat.send onto); the router's tiers
    // never consult it, and the need tier is one of them.
    connect(API, PLAN);
    const cfg = { agents: { defaults: { models: { [FLAGSHIP.ref]: {} } } } } as unknown as PlayerOneConfig;
    expect(resolveRoute({ cfg, context: { need: "cheap" } }).primary).toEqual({ provider: API, model: "l7-small" });
  });

  it("skips a model the operator told routing to ignore", () => {
    connect(API, PLAN);
    setModelIgnored(`${API}/l7-small`, true);
    flushRouterCaches();
    prime();
    const route = resolveRoute({ cfg: {}, context: { need: "cheap" } });
    expect(route.primary).toEqual({ provider: API, model: "l7-mini" });
    expect(route.dropped).toBeUndefined();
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
    expect(route.thinking).toMatchObject({ [`${API}/l7-mini`]: "low" });
    expect(resolveRoute({ cfg: {}, context: {} }).source).toBe("platform");
  });

  it("gives the default chain the need's answer", () => {
    connect(API, PLAN);
    table({ default: { need: "fast" } });
    const route = resolveRoute({ cfg: {}, context: {} });
    expect(route.source).toBe("default");
    // A default written by need picks on the account the implicit default names.
    expect(chainOf(route)).toEqual([`${API}/l7-mini`, `${API}/l7-flagship`]);
  });

  it("stays on its account when another provider connects after the table compiled", () => {
    connect(API);
    table({ default: { need: "cheap" } });
    expect(resolveRoute({ cfg: {}, context: {} }).primary).toEqual({ provider: API, model: "l7-small" });
    upsertProvider({ id: PLAN, type: PLAN, enabled: true, discovery: false }, "operator");
    expect(resolveRoute({ cfg: {}, context: {} }).primary).toEqual({ provider: API, model: "l7-small" });
    expect(resolveRoute({ cfg: {}, context: { account: { provider: PLAN } } }).primary).toEqual({
      provider: PLAN,
      model: "plan-quick",
    });
  });

  it("serves a per-chat route", async () => {
    connect(API, PLAN);
    await setSessionRoute("agent:main:chat-need", { need: "cheap" });
    const route = resolveRoute({ cfg: {}, context: { sessionId: "agent:main:chat-need" } });
    expect(route.source).toBe("session");
    expect(route.primary).toEqual({ provider: API, model: "l7-small" });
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
