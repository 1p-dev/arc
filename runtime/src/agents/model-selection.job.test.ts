/**
 * `resolveModelForJob` through the real Model Router ({L7}'s fixture
 * catalogue): the route's model and level with the rule that chose it and the
 * rest of its chain, and `account`, the account a pick by need stays on
 * (agents/model-picks.ts); and `jobAccount`, which says what that account is.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../test/helpers/models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resetLogger, setLoggerOverride } from "../logging/logger.js";
import { modelKey } from "./model-key.js";
import { resetModelPicksForTests } from "./model-picks.js";
import { jobAccount, resolveModelForJob } from "./model-selection.js";
import { setProvidersDbPathForTests, upsertProvider } from "./providers/store.js";
import { _routerInternals, flushRouterCaches, markRouteModelUnavailable, resolveRoute } from "./routing/router.js";
import { setRoutingDbPathForTests, writeRoutingTable } from "./routing/store.js";

useFixtureCatalogue();

const FLAGSHIP = fixtureModel("l7-flagship");
const API = FLAGSHIP.provider;
const PLAN = fixtureModel("plan-strong").provider;
const JUDGE = fixtureModel("media-judge");
const NO_CONFIG = {} as PlayerOneConfig;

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
  it("answers with the route's model and level, on the account the job's own route names", () => {
    connect(API, PLAN);
    const route = resolveRoute({ cfg: NO_CONFIG, context: { agentId: "main", need: "fast" } });
    const job = resolveModelForJob({ cfg: NO_CONFIG, agentId: "main", need: "fast" });
    expect(job?.ref).toEqual(route.primary);
    expect(job?.thinking).toBe(
      route.primary ? route.thinking?.[modelKey(route.primary.provider, route.primary.model)] : undefined,
    );
    // The agent's route leads with the API provider, so the pick stays there, plan rows or not.
    expect(job?.ref?.provider).toBe(API);
    expect(job?.needSource).toBe("catalogue");
  });

  it("with an account, stays on it through the router, and carries its auth profile", () => {
    connect(API, PLAN);
    const job = resolveModelForJob({
      cfg: NO_CONFIG,
      need: "cheap",
      account: { provider: PLAN, profileId: "plan:me" },
      attended: true,
    });
    expect(job?.ref).toEqual({ provider: PLAN, model: "plan-quick" });
    expect(job?.profileId).toBe("plan:me");
  });

  it("with pickOnly, is the account's own pick below the rules, with the rest after it", () => {
    connect(API, PLAN);
    expect(
      resolveModelForJob({ cfg: NO_CONFIG, need: "fast", account: { provider: API }, attended: true, pickOnly: true }),
    ).toEqual({
      ref: { provider: API, model: "l7-mini" },
      thinking: "low",
      fallbacks: [{ ref: { provider: API, model: "l7-flagship" }, thinking: "low" }],
      needSource: "catalogue",
    });
  });

  it("with pickOnly, leads with the operator's pick from any account, the account's ranking behind it", () => {
    connect(API, PLAN);
    const elsewhere = {
      agents: { defaults: { modelPicks: { fast: `${PLAN}/plan-strong` } } },
    } as unknown as PlayerOneConfig;
    const job = resolveModelForJob({
      cfg: elsewhere,
      need: "fast",
      account: { provider: API },
      attended: true,
      pickOnly: true,
    });
    expect(job?.ref).toEqual({ provider: PLAN, model: "plan-strong" });
    expect(job?.needSource).toBe("modelPicks");
    expect(job?.ref && job.fallbacks?.map((entry) => entry.ref.provider)).toEqual([API, API]);
  });

  it("with pickOnly, passes over a model the routing store has flagged", () => {
    connect(API, PLAN);
    markRouteModelUnavailable(API, "l7-mini");
    expect(
      resolveModelForJob({ cfg: NO_CONFIG, need: "fast", account: { provider: API }, attended: true, pickOnly: true }),
    ).toEqual({ ref: { provider: API, model: "l7-flagship" }, thinking: "low", needSource: "catalogue" });
  });

  it("with pickOnly, runs on the session's own model when the account has no row for the need, and names nothing else", () => {
    connect(API, PLAN, JUDGE.provider);
    // Connected, but its only row is a judgement specialist that never chats.
    const judge = resolveModelForJob({
      cfg: NO_CONFIG,
      need: "fast",
      account: { provider: JUDGE.provider, model: JUDGE.id },
      attended: true,
      pickOnly: true,
    });
    expect(judge?.ref).toEqual({ provider: JUDGE.provider, model: JUDGE.id });
    expect(judge?.needSource).toBe("session-model");
    expect(
      resolveModelForJob({
        cfg: NO_CONFIG,
        need: "fast",
        account: { provider: "player-one-fixture-uncatalogued" },
        attended: true,
        pickOnly: true,
      })?.ref,
    ).toBeUndefined();
  });

  describe("jobAccount", () => {
    it("is the turn's own model and credential when a turn is behind the job, and attended", () => {
      connect(API, PLAN);
      expect(
        jobAccount({ cfg: NO_CONFIG, agentId: "main", turn: { provider: PLAN, model: "plan-strong", profileId: "p" } }),
      ).toEqual({ account: { provider: PLAN, model: "plan-strong", profileId: "p" }, attended: true });
    });

    it("is the model the chat's session last ran, with its pinned profile, and attended", () => {
      connect(API, PLAN);
      expect(
        jobAccount({
          cfg: NO_CONFIG,
          agentId: "main",
          session: { modelProvider: PLAN, model: "plan-quick", authProfileOverride: `${PLAN}:me` },
        }),
      ).toEqual({ account: { provider: PLAN, model: "plan-quick", profileId: `${PLAN}:me` }, attended: true });
    });

    it("leaves out the chat's account when the model is another provider's, as after a fallback answered", () => {
      connect(API, PLAN);
      expect(
        jobAccount({
          cfg: NO_CONFIG,
          agentId: "main",
          session: { modelProvider: API, model: "l7-mini", authProfileOverride: `${PLAN}:me` },
        }),
      ).toEqual({ account: { provider: API, model: "l7-mini" }, attended: true });
    });

    it("goes by the default route's provider for a chat that hasn't run yet", () => {
      connect(API, PLAN);
      const of = (authProfileOverride: string) =>
        jobAccount({ cfg: NO_CONFIG, agentId: "main", session: { authProfileOverride } })?.account;
      expect(of(`${API}:me`)).toEqual({ provider: API, model: "l7-flagship", profileId: `${API}:me` });
      expect(of(`${PLAN}:me`)).toEqual({ provider: API, model: "l7-flagship" });
    });

    it("is the agent's own route with no chat behind the job, and unattended", () => {
      connect(API, PLAN);
      expect(jobAccount({ cfg: NO_CONFIG, agentId: "main" })).toEqual({
        account: { provider: API, model: "l7-flagship" },
        attended: false,
      });
    });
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

    it("is absent from an account's own pick, which sits below the rules", () => {
      connect(API, PLAN);
      rule("ranker", [{ provider: "scope", value: "search-ranking" }], [FLAGSHIP.ref]);
      const job = resolveModelForJob({
        cfg: NO_CONFIG,
        scope: "search-ranking",
        need: "fast",
        account: { provider: API },
        attended: true,
        pickOnly: true,
      });
      expect(job?.ref).toEqual({ provider: API, model: "l7-mini" });
      expect(job).not.toHaveProperty("ruleId");
    });
  });
});
