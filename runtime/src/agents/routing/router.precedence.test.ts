import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fixtureCatalogue, fixtureModel, useFixtureCatalogue } from "../../../test/helpers/models.js";
import type { ModelRoutingConfig } from "../../config/types.model-routing.js";
import { resetLogger, setLoggerOverride } from "../../logging/logger.js";
import { resetModelPicksForTests } from "../model-picks.js";
import { setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import type { RoutingContext } from "./providers.js";
import { _routerInternals, flushRouterCaches, resolveRoute } from "./router.js";
import {
  activateRoute,
  deactivateRoute,
  setRoutingDbPathForTests,
  setSessionRoute,
  writeRoutingTable,
} from "./store.js";

/**
 * TODAY's order of precedence in `resolveRoute`, every tier in one walk, so a
 * change to it is a deliberate edit of this table (the production sweep,
 * private-repo/1p/plans/routable-model-lists/sections/06-production-sweep.md,
 * phase 1). One context matches every tier at once; each step takes the
 * winning tier away and the next one answers:
 *
 *   activation > the chat's own route > the first rule that matches (an
 *   earlier rule beats a later one) > the agent's own models (the rule
 *   `agent-<id>`, appended last) > a pick by need > the capability role for
 *   the run's scope > the Default order > the implicit default.
 *
 * The chat's pin and a model the caller names sit above all of this and are
 * applied by the caller (commands/agent.ts), so they are not here; the
 * subscription step after the tier is pinned in router.subscription-step.test.ts.
 * Phase 3 ("one owner each") may move the default asked with no context and
 * the pin over the route; those changes edit this file on purpose.
 *
 * Fixture providers throughout: a per-token API provider whose rows grade for
 * coding, and a graded provider ({L7}) the need tier ranks.
 */

useFixtureCatalogue();

const API = fixtureModel("api-flagship").provider;
const L7 = fixtureModel("l7-flagship").provider;
const SESSION_KEY = "agent:main:aa:precedence";

const ACTIVATION = fixtureModel("l7-mini").ref;
const CHAT_ROUTE = fixtureModel("l7-small").ref;
const FIRST_RULE = fixtureModel("api-mini").ref;
const AGENT_MODELS = fixtureModel("api-thinker").ref;
const DEFAULT_ORDER = fixtureModel("l7-flagship").ref;

function prime(): void {
  const rows = fixtureCatalogue()
    .providers.filter((provider) => provider.id === API || provider.id === L7)
    .flatMap((provider) => provider.models.map((row) => `${provider.id}/${row.id}`));
  _routerInternals.primedCatalogForTests = {
    known: new Set(rows),
    capabilities: new Map(),
    contextWindows: new Map(),
    inputs: new Map(),
    firstModelByProvider: new Map([
      [API, "api-flagship"],
      [L7, "l7-flagship"],
    ]),
    signature: "router-precedence-fixture",
  };
}

beforeEach(() => {
  setLoggerOverride({ level: "silent" });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-precedence-"));
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  setProvidersDbPathForTests(path.join(dir, "providers.db"));
  for (const id of [API, L7]) {
    upsertProvider({ id, type: id, enabled: true, discovery: false }, "operator");
  }
  resetModelPicksForTests();
  flushRouterCaches();
  prime();
});

afterEach(() => {
  deactivateRoute({ sessionKey: SESSION_KEY, owner: "voice" });
  setRoutingDbPathForTests(null);
  setProvidersDbPathForTests(null);
  _routerInternals.primedCatalogForTests = null;
  resetModelPicksForTests();
  flushRouterCaches();
  setLoggerOverride(null);
  resetLogger();
});

function primaryOf(route: ReturnType<typeof resolveRoute>): string | undefined {
  return route.primary ? `${route.primary.provider}/${route.primary.model}` : undefined;
}

describe("resolveRoute's order of precedence, today", () => {
  it("answers from the highest tier present, and from the next one when it goes", async () => {
    const table: ModelRoutingConfig = {
      rules: [
        { id: "web-chat", when: [{ provider: "surface", value: "ui" }], use: { models: [FIRST_RULE] } },
        // The agent's own models: the rule on the agent, last in the list (routing-chain-order.ts).
        { id: "agent-main", when: [{ provider: "agent", value: "main" }], use: { models: [AGENT_MODELS] } },
      ],
      default: { models: [DEFAULT_ORDER] },
    };
    const context: RoutingContext = {
      agentId: "main",
      sessionId: SESSION_KEY,
      surface: "ui",
      scope: "coding",
      need: "cheap",
      account: { provider: L7 },
    };
    const write = () => {
      writeRoutingTable(table);
      flushRouterCaches();
      prime();
    };
    write();
    await setSessionRoute(SESSION_KEY, { models: [CHAT_ROUTE] });
    activateRoute({ sessionKey: SESSION_KEY, use: { models: [ACTIVATION] }, owner: "voice" });

    const walk: Array<{
      tier: string;
      expected: { source: string; primary?: string; rule?: string; provider?: string };
      remove: () => void | Promise<void>;
    }> = [
      {
        tier: "an activation",
        expected: { source: "activation", primary: ACTIVATION },
        remove: () => deactivateRoute({ sessionKey: SESSION_KEY, owner: "voice" }),
      },
      {
        tier: "the chat's own route",
        expected: { source: "session", primary: CHAT_ROUTE },
        remove: () => setSessionRoute(SESSION_KEY, null),
      },
      {
        tier: "the first rule that matches",
        expected: { source: "rule", rule: "web-chat", primary: FIRST_RULE },
        remove: () => {
          table.rules = table.rules?.filter((rule) => rule.id !== "web-chat");
          write();
        },
      },
      {
        tier: "the agent's own models, the last rule",
        expected: { source: "rule", rule: "agent-main", primary: AGENT_MODELS },
        remove: () => {
          table.rules = [];
          write();
        },
      },
      {
        tier: "a pick by need, on the job's account",
        expected: { source: "need", provider: L7 },
        remove: () => {
          delete context.need;
          delete context.account;
        },
      },
      {
        tier: "the capability role for the run's scope",
        expected: { source: "capability", provider: API },
        remove: () => {
          delete context.scope;
        },
      },
      {
        tier: "the Default order",
        expected: { source: "default", primary: DEFAULT_ORDER },
        remove: () => {
          delete table.default;
          write();
        },
      },
      {
        tier: "the implicit default",
        expected: { source: "platform" },
        remove: () => {},
      },
    ];

    const answered: string[] = [];
    for (const step of walk) {
      const route = resolveRoute({ cfg: {}, context });
      answered.push(route.source);
      expect(route.source, step.tier).toBe(step.expected.source);
      if (step.expected.primary) {
        expect(primaryOf(route), step.tier).toBe(step.expected.primary);
      }
      if (step.expected.rule) {
        expect(route.matchedRuleId, step.tier).toBe(step.expected.rule);
      }
      if (step.expected.provider) {
        expect(route.primary?.provider, step.tier).toBe(step.expected.provider);
      }
      await step.remove();
    }
    expect(answered).toEqual(["activation", "session", "rule", "rule", "need", "capability", "default", "platform"]);
  });

  it("lets an operator rule on the run's scope beat the built-in capability role", () => {
    writeRoutingTable({
      rules: [{ id: "coding", when: [{ provider: "scope", value: "coding" }], use: { models: [AGENT_MODELS] } }],
      default: { models: [DEFAULT_ORDER] },
    });
    flushRouterCaches();
    prime();
    const route = resolveRoute({ cfg: {}, context: { agentId: "main", scope: "coding" } });
    expect(route.source).toBe("rule");
    expect(route.matchedRuleId).toBe("coding");
    expect(primaryOf(route)).toBe(AGENT_MODELS);
  });

  it("lets a rule on the work beat the agent's own models, because it comes first", () => {
    writeRoutingTable({
      rules: [
        { id: "coding", when: [{ provider: "scope", value: "coding" }], use: { models: [FIRST_RULE] } },
        { id: "agent-main", when: [{ provider: "agent", value: "main" }], use: { models: [AGENT_MODELS] } },
      ],
      default: { models: [DEFAULT_ORDER] },
    });
    flushRouterCaches();
    prime();
    expect(primaryOf(resolveRoute({ cfg: {}, context: { agentId: "main", scope: "coding" } }))).toBe(FIRST_RULE);
    // Without the work, the agent's own models serve it.
    expect(primaryOf(resolveRoute({ cfg: {}, context: { agentId: "main" } }))).toBe(AGENT_MODELS);
  });
});
