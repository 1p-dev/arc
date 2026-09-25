/**
 * `resolveModelForJob` through the real Model Router ({L7}'s fixture
 * catalogue): the route's model and level with the rule that chose it and the
 * rest of its chain, and `provider`, which narrows a pick by need to one
 * provider's own need-tier chain.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../test/helpers/models.js";
import type { EasyConfig } from "../config/config.js";
import { resetLogger, setLoggerOverride } from "../logging/logger.js";
import { modelKey } from "./model-key.js";
import { resetModelPicksForTests } from "./model-picks.js";
import { resolveModelForJob } from "./model-selection.js";
import { setProvidersDbPathForTests, upsertProvider } from "./providers/store.js";
import { _routerInternals, flushRouterCaches, markRouteModelUnavailable, resolveRoute } from "./routing/router.js";
import { setRoutingDbPathForTests, writeRoutingTable } from "./routing/store.js";

useFixtureCatalogue();

const FLAGSHIP = fixtureModel("l7-flagship");
const API = FLAGSHIP.provider;
const PLAN = fixtureModel("plan-strong").provider;
const JUDGE = fixtureModel("media-judge");
const NO_CONFIG = {} as EasyConfig;

function prime(): void {
  const rows = [API, PLAN].flatMap((provider) =>
    ["l7-flagship", "l7-tiny", "l7-mini", "l7-small", "l7-ungraded", "plan-strong", "plan-quick"].map(
      (id) => `${provider}/${id}`,
    ),
  );
  _routerInternals.primedCatalogForTests = {
    known: new Set([...rows, JUDGE.ref]),
    capabilities: new Map(),
    contextWindows: new Map(),
    inputs: new Map(),
    firstModelByProvider: new Map([
      [API, "l7-flagship"],
      [PLAN, "plan-strong"],
    ]),
    signature: "job-model-fixture",
  };
}

function connect(...providers: string[]): void {
  for (const id of providers) {
    upsertProvider({ id, type: id, enabled: true, discovery: false }, "operator");
  }
  flushRouterCaches();
  prime();
}

beforeEach(() => {
  setLoggerOverride({ level: "silent" });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "job-model-"));
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  setProvidersDbPathForTests(path.join(dir, "providers.db"));
  resetModelPicksForTests();
  flushRouterCaches();
  prime();
});

afterEach(() => {
  setRoutingDbPathForTests(null);
  setProvidersDbPathForTests(null);
  _routerInternals.primedCatalogForTests = null;
  resetModelPicksForTests();
  flushRouterCaches();
  setLoggerOverride(null);
  resetLogger();
});

describe("resolveModelForJob", () => {
  it("without a provider, answers with the route's model and level, as before", () => {
    connect(API, PLAN);
    const route = resolveRoute({ cfg: NO_CONFIG, context: { agentId: "main", need: "fast" } });
    const job = resolveModelForJob({ cfg: NO_CONFIG, agentId: "main", need: "fast" });
    expect(job?.ref).toEqual(route.primary);
    expect(job?.thinking).toBe(
      route.primary ? route.thinking?.[modelKey(route.primary.provider, route.primary.model)] : undefined,
    );
    // Across both providers the need tier leads with the plan's row.
    expect(job?.ref.provider).toBe(PLAN);
  });

  it("with a provider and a need, is the first entry of that provider's need-tier chain, with the rest after it", () => {
    connect(API, PLAN);
    expect(resolveModelForJob({ cfg: NO_CONFIG, agentId: "main", need: "fast", provider: API })).toEqual({
      ref: { provider: API, model: "l7-mini" },
      thinking: "low",
      fallbacks: [{ ref: { provider: API, model: "l7-flagship" }, thinking: "low" }],
    });
  });

  it("with a provider and a need, leads with the operator's pick only when it names that provider", () => {
    connect(API, PLAN);
    const own = { agents: { defaults: { modelPicks: { fast: `${API}/l7-small` } } } } as unknown as EasyConfig;
    expect(resolveModelForJob({ cfg: own, need: "fast", provider: API })?.ref).toEqual({
      provider: API,
      model: "l7-small",
    });
    const elsewhere = {
      agents: { defaults: { modelPicks: { fast: `${PLAN}/plan-strong` } } },
    } as unknown as EasyConfig;
    expect(resolveModelForJob({ cfg: elsewhere, need: "fast", provider: API })?.ref).toEqual({
      provider: API,
      model: "l7-mini",
    });
  });

  it("with a provider and a need, passes over a model the routing store has flagged", () => {
    connect(API, PLAN);
    markRouteModelUnavailable(API, "l7-mini");
    expect(resolveModelForJob({ cfg: NO_CONFIG, need: "fast", provider: API })).toEqual({
      ref: { provider: API, model: "l7-flagship" },
      thinking: "low",
    });
  });

  it("is undefined when the provider has no entry for the need, or is not connected", () => {
    connect(API, PLAN, JUDGE.provider);
    // Connected, but its only row is a judgement specialist that never chats.
    expect(resolveModelForJob({ cfg: NO_CONFIG, need: "fast", provider: JUDGE.provider })).toBeUndefined();
    expect(resolveModelForJob({ cfg: NO_CONFIG, need: "fast", provider: "easy-fixture-uncatalogued" })).toBeUndefined();
  });

  it("with a provider but no need, answers as it would without one", () => {
    connect(API, PLAN);
    expect(resolveModelForJob({ cfg: NO_CONFIG, agentId: "main", provider: API })).toEqual(
      resolveModelForJob({ cfg: NO_CONFIG, agentId: "main" }),
    );
  });

  describe("the rule that chose the model", () => {
    function rule(id: string, when: Array<{ provider: string; value: string }>, models: string[]): void {
      writeRoutingTable({ rules: [{ id, when, use: { models } }] });
      flushRouterCaches();
      prime();
    }

    it("is named when a rule chose it, with the rule's chain after it", () => {
      connect(API, PLAN);
      rule(
        "ranker",
        [{ provider: "scope", value: "search-ranking" }],
        [`${FLAGSHIP.ref}[high]`, `${API}/l7-mini[off]`],
      );
      expect(resolveModelForJob({ cfg: NO_CONFIG, agentId: "main", scope: "search-ranking", need: "fast" })).toEqual({
        ref: { provider: API, model: "l7-flagship" },
        thinking: "high",
        ruleId: "ranker",
        fallbacks: [{ ref: { provider: API, model: "l7-mini" }, thinking: "off" }],
      });
    });

    it("is absent when no rule did", () => {
      connect(API, PLAN);
      rule("titles", [{ provider: "scope", value: "auto-title" }], [FLAGSHIP.ref]);
      expect(
        resolveModelForJob({ cfg: NO_CONFIG, agentId: "main", scope: "search-ranking", need: "fast" }),
      ).not.toHaveProperty("ruleId");
    });

    it("is absent from a provider's need pick, which sits below the rules", () => {
      connect(API, PLAN);
      rule("ranker", [{ provider: "scope", value: "search-ranking" }], [FLAGSHIP.ref]);
      const job = resolveModelForJob({ cfg: NO_CONFIG, scope: "search-ranking", need: "fast", provider: API });
      expect(job?.ref).toEqual({ provider: API, model: "l7-mini" });
      expect(job).not.toHaveProperty("ruleId");
    });
  });
});
