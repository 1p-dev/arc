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

const judgement = vi.hoisted(() => ({
  target: null as { provider: string; model: string } | null,
  refusal: undefined as string | undefined,
}));

vi.mock("../judge/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../judge/service.js")>()),
  resolveJudgementTarget: () => judgement.target,
}));
vi.mock("../judge/turn-refusal.js", () => ({ judgementTurnRefusal: () => judgement.refusal }));

import { resetModelPicksForTests } from "../agents/model-picks.js";
import { setProvidersDbPathForTests, upsertProvider } from "../agents/providers/store.js";
import { _routerInternals, flushRouterCaches } from "../agents/routing/router.js";
import { setRoutingDbPathForTests, writeRoutingTable } from "../agents/routing/store.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resetLogger, setLoggerOverride } from "../logging/logger.js";
import { createRankedSearchDeps, SEARCH_RANKING_ROUTING_SCOPE } from "./context-search-ranker.runtime.js";

useFixtureCatalogue();

const FLAGSHIP = fixtureModel("l7-flagship");
const API = FLAGSHIP.provider;
const PLAN = fixtureModel("plan-strong").provider;
const JUDGE = fixtureModel("media-judge");
const TRIAL = fixtureModel("trial-free").provider;

function prime(): void {
  const rows = [API, PLAN].flatMap((provider) =>
    ["l7-flagship", "l7-tiny", "l7-mini", "l7-small", "l7-ungraded", "plan-strong", "plan-quick"].map(
      (id) => `${provider}/${id}`,
    ),
  );
  _routerInternals.primedCatalogForTests = {
    known: new Set([...rows, JUDGE.ref, `${TRIAL}/trial-free`]),
    capabilities: new Map(),
    contextWindows: new Map(),
    inputs: new Map(),
    firstModelByProvider: new Map([
      [API, "l7-flagship"],
      [PLAN, "plan-strong"],
      [TRIAL, "trial-free"],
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

function choose(cfg: PlayerOneConfig = {} as PlayerOneConfig, turn?: { modelProvider: string; modelId: string }) {
  return createRankedSearchDeps({ agentId: "main", config: cfg, ...turn }).chooseRanker();
}

beforeEach(() => {
  setLoggerOverride({ level: "silent" });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ranker-routing-"));
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  setProvidersDbPathForTests(path.join(dir, "providers.db"));
  resetModelPicksForTests();
  judgement.target = null;
  judgement.refusal = undefined;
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
    expect(choose()).toEqual({ kind: "chat", provider: API, model: "l7-flagship", step: "rule", ruleId: "ranker" });
  });

  it("ignores a general rule that happens to match the ranker's run, and ranks with the judgement model (#841)", () => {
    connect(API, PLAN);
    judgement.target = { provider: "typesafe", model: "jev-1.13.0" };
    writeRoutingTable({
      rules: [{ id: "agent-main", when: [{ provider: "agent", value: "main" }], use: { models: [FLAGSHIP.ref] } }],
    });
    flushRouterCaches();
    prime();
    expect(choose()).toEqual({ kind: "judgement", provider: "typesafe", model: "jev-1.13.0", step: "judgement" });
  });

  it("takes a rule only when its conditions name the search-ranking scope, alone or among others", () => {
    connect(API, PLAN);
    judgement.target = { provider: "typesafe", model: "jev-1.13.0" };
    writeRoutingTable({
      rules: [
        {
          id: "ranker-for-main",
          when: [
            { provider: "agent", value: "main" },
            { provider: "scope", op: "in", value: ["auto-title", SEARCH_RANKING_ROUTING_SCOPE] },
          ],
          use: { models: [FLAGSHIP.ref] },
        },
      ],
    });
    flushRouterCaches();
    prime();
    expect(choose()).toEqual({
      kind: "chat",
      provider: API,
      model: "l7-flagship",
      step: "rule",
      ruleId: "ranker-for-main",
    });
  });

  it("carries the rule's whole chain, each entry with its level, for the chat ranker to fall through (#841)", () => {
    connect(API, PLAN);
    rule([`${FLAGSHIP.ref}[high]`, `${API}/l7-mini[off]`]);
    expect(choose()).toEqual({
      kind: "chat",
      provider: API,
      model: "l7-flagship",
      level: "high",
      step: "rule",
      ruleId: "ranker",
      next: [{ provider: API, model: "l7-mini", level: "off" }],
    });
  });

  it("runs the judgement route when the rule names a judgement model", () => {
    connect(API, PLAN, JUDGE.provider);
    rule([JUDGE.ref]);
    expect(choose()).toEqual({
      kind: "judgement",
      provider: JUDGE.provider,
      model: "media-judge",
      step: "rule",
      ruleId: "ranker",
    });
  });

  it("is the connected judgement model when no rule matches", () => {
    connect(API, PLAN);
    judgement.target = { provider: "typesafe", model: "jev-1.13.0" };
    expect(choose()).toEqual({ kind: "judgement", provider: "typesafe", model: "jev-1.13.0", step: "judgement" });
  });

  it("is the fast pick for the provider the turn runs on, not the fastest anywhere (#841)", () => {
    connect(API, PLAN);
    // Across both providers the need tier leads with the plan's quick row;
    // the ranker stays on the turn's own provider.
    // The rest of that provider's fast chain comes along, each entry with
    // its level, for the chat ranker to fall through to.
    expect(choose({} as PlayerOneConfig, { modelProvider: API, modelId: "l7-flagship" })).toEqual({
      kind: "chat",
      provider: API,
      model: "l7-mini",
      level: "low",
      step: "fast",
      next: [{ provider: API, model: "l7-flagship", level: "low" }],
    });
  });

  it("takes the provider of the agent's default model when no turn names one", () => {
    connect(API, PLAN);
    expect(choose()).toMatchObject({ kind: "chat", provider: API, model: "l7-mini", step: "fast" });
  });

  it("honours the operator's fast pick, which may name another account: the operator chose it", () => {
    connect(API, PLAN);
    const turn = { modelProvider: API, modelId: "l7-flagship" };
    const own = { agents: { defaults: { modelPicks: { fast: `${API}/l7-small` } } } } as unknown as PlayerOneConfig;
    expect(choose(own, turn)).toMatchObject({ kind: "chat", provider: API, model: "l7-small", step: "fast" });
    const elsewhere = {
      agents: { defaults: { modelPicks: { fast: `${PLAN}/plan-strong` } } },
    } as unknown as PlayerOneConfig;
    expect(choose(elsewhere, turn)).toMatchObject({ kind: "chat", provider: PLAN, model: "plan-strong", step: "fast" });
    // With none, the pick is the turn's own account's.
    expect(choose({} as PlayerOneConfig, turn)).toMatchObject({
      kind: "chat",
      provider: API,
      model: "l7-mini",
      step: "fast",
    });
  });

  it("with no turn behind the call, picks on the agent's own route's account", () => {
    connect(API, PLAN);
    expect(choose({} as PlayerOneConfig)).toMatchObject({
      kind: "chat",
      provider: API,
      model: "l7-mini",
      step: "fast",
    });
  });

  it("with no turn behind the call, never runs on an account whose terms rule out background use", () => {
    // An operator's tools invoke has no session: the job is unattended, so a
    // trial account gives it no pick and no last resort, and it never moves to
    // another account; the search reports the ranking failed.
    connect(TRIAL);
    expect(choose({} as PlayerOneConfig)).toBeNull();
    // The search names why: the account's terms, and the rule that would give ranking a model.
    const deps = createRankedSearchDeps({ agentId: "main", config: {} as PlayerOneConfig });
    expect(deps.chooseRanker()).toBeNull();
    expect(deps.noRankerReason?.()).toBe(
      `the account this agent runs on (${TRIAL}) has terms that don't allow background use, so search ranking has no model. Add a routing rule for search ranking to choose one`,
    );
    // Inside a turn on the same account, the turn's own model still ranks.
    expect(choose({} as PlayerOneConfig, { modelProvider: TRIAL, modelId: "trial-free" })).toEqual({
      kind: "chat",
      provider: TRIAL,
      model: "trial-free",
      step: "session",
    });
    // Chat fallback enforces the same unattended/terms gate when no turn backs the call.
    expect(deps.chooseChatFallback?.()).toBeNull();
    expect(deps.noRankerReason?.()).toBe(
      `the account this agent runs on (${TRIAL}) has terms that don't allow background use, so search ranking has no model. Add a routing rule for search ranking to choose one`,
    );
    const inTurnDeps = createRankedSearchDeps({
      agentId: "main",
      config: {} as PlayerOneConfig,
      modelProvider: TRIAL,
      modelId: "trial-free",
    });
    expect(inTurnDeps.chooseChatFallback?.()).toEqual({
      kind: "chat",
      provider: TRIAL,
      model: "trial-free",
      step: "session",
    });
  });

  it("says the decision model is refused for the turn, not that none is connected", () => {
    const deps = createRankedSearchDeps({ agentId: "main", config: {} as PlayerOneConfig });
    expect(deps.chooseRanker()).toBeNull();
    expect(deps.noRankerReason?.()).toBeUndefined();

    judgement.refusal = "This isn't used for other people's chats.";
    expect(deps.chooseRanker()).toBeNull();
    expect(deps.noRankerReason?.()).toBe(
      "the decision model is refused for this turn: This isn't used for other people's chats",
    );
  });

  it("falls to the turn's own model when its provider has no fast pick", () => {
    connect(API, PLAN);
    expect(
      choose({} as PlayerOneConfig, { modelProvider: "player-one-fixture-uncatalogued", modelId: "their-model" }),
    ).toEqual({
      kind: "chat",
      provider: "player-one-fixture-uncatalogued",
      model: "their-model",
      step: "session",
    });
  });

  it("is the model the turn runs on when nothing else answers", () => {
    expect(choose({} as PlayerOneConfig, { modelProvider: "anthropic", modelId: "claude-turn" })).toEqual({
      kind: "chat",
      provider: "anthropic",
      model: "claude-turn",
      step: "session",
    });
  });
});
