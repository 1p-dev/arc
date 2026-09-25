/**
 * The ranker's model, through the real Model Router ({L7}'s fixture
 * catalogue): the operator's `search-ranking` rule first, a judgement model in
 * it running the judgement route; then the connected judgement model; then the
 * router's `fast` pick, which honours `agents.defaults.modelPicks`; then the
 * model the turn runs on. Only the judgement target is doubled.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../test/helpers/models.js";

const judgement = vi.hoisted(() => ({ target: null as { provider: string; model: string } | null }));

vi.mock("../judge/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../judge/service.js")>()),
  resolveJudgementTarget: () => judgement.target,
}));

import { resetModelPicksForTests } from "../agents/model-picks.js";
import { setProvidersDbPathForTests, upsertProvider } from "../agents/providers/store.js";
import { _routerInternals, flushRouterCaches } from "../agents/routing/router.js";
import { setRoutingDbPathForTests, writeRoutingTable } from "../agents/routing/store.js";
import type { EasyConfig } from "../config/config.js";
import { resetLogger, setLoggerOverride } from "../logging/logger.js";
import { createRankedSearchDeps, SEARCH_RANKING_ROUTING_SCOPE } from "./context-search-ranker.runtime.js";

useFixtureCatalogue();

const FLAGSHIP = fixtureModel("l7-flagship");
const API = FLAGSHIP.provider;
const PLAN = fixtureModel("plan-strong").provider;
const JUDGE = fixtureModel("media-judge");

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
    signature: "ranker-routing-fixture",
  };
}

function connect(...providers: string[]): void {
  for (const id of providers) {
    upsertProvider({ id, type: id, enabled: true, discovery: false }, "operator");
  }
  flushRouterCaches();
  prime();
}

function rule(models: string[]): void {
  writeRoutingTable({
    rules: [{ id: "ranker", when: [{ provider: "scope", value: SEARCH_RANKING_ROUTING_SCOPE }], use: { models } }],
  });
  flushRouterCaches();
  prime();
}

function choose(cfg: EasyConfig = {} as EasyConfig, turn?: { modelProvider: string; modelId: string }) {
  return createRankedSearchDeps({ agentId: "main", config: cfg, ...turn }).chooseRanker();
}

beforeEach(() => {
  setLoggerOverride({ level: "silent" });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ranker-routing-"));
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  setProvidersDbPathForTests(path.join(dir, "providers.db"));
  resetModelPicksForTests();
  judgement.target = null;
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

describe("the ranker's model", () => {
  it("is the operator's search-ranking rule, over a connected judgement model", () => {
    connect(API, PLAN);
    judgement.target = { provider: "typesafe", model: "jev-1.13.0" };
    rule([FLAGSHIP.ref]);
    expect(choose()).toEqual({ kind: "chat", provider: API, model: "l7-flagship" });
  });

  it("runs the judgement route when the rule names a judgement model", () => {
    connect(API, PLAN, JUDGE.provider);
    rule([JUDGE.ref]);
    expect(choose()).toEqual({ kind: "judgement", provider: JUDGE.provider, model: "media-judge" });
  });

  it("is the connected judgement model when no rule matches", () => {
    connect(API, PLAN);
    judgement.target = { provider: "typesafe", model: "jev-1.13.0" };
    expect(choose()).toEqual({ kind: "judgement", provider: "typesafe", model: "jev-1.13.0" });
  });

  it("is the router's fast pick with neither", () => {
    connect(API, PLAN);
    expect(choose()).toEqual({ kind: "chat", provider: PLAN, model: "plan-quick" });
  });

  it("honours the operator's fast pick", () => {
    connect(API, PLAN);
    const cfg = { agents: { defaults: { modelPicks: { fast: `${API}/l7-mini` } } } } as unknown as EasyConfig;
    expect(choose(cfg)).toEqual({ kind: "chat", provider: API, model: "l7-mini" });
  });

  it("is the model the turn runs on when nothing else answers", () => {
    expect(choose({} as EasyConfig, { modelProvider: "anthropic", modelId: "claude-turn" })).toEqual({
      kind: "chat",
      provider: "anthropic",
      model: "claude-turn",
    });
  });
});
