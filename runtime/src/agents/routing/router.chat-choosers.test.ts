import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../../test/helpers/models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { resetLogger, setLoggerOverride } from "../../logging/logger.js";
import { setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { saveAuthProfileStore } from "../auth-profiles.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { resetModelPicksForTests } from "../model-picks.js";
import { setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import { ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL } from "./pool-fence-seen.js";
import { _routerInternals, flushRouterCaches, markRouteModelUnavailable, resolveRoute } from "./router.js";
import {
  activateRoute,
  setModelSwitch,
  setRoutingDbPathForTests,
  setSessionRoute,
  writeRoutingTable,
} from "./store.js";

/**
 * The routing experience, lane 2: every tier of the router asks the one rule
 * (canon/model-routability.ts) for each row it chooses by itself, so what
 * Simulate shows (`resolveRoute`, the same call) is what a run tries. Fixture
 * providers ({L7}'s graded ones): API holds keys only, PLAN another account.
 */

useFixtureCatalogue();

const API = fixtureModel("l7-flagship").provider;
const PLAN = fixtureModel("plan-strong").provider;
const FLAGSHIP = `${API}/l7-flagship`;
const MINI = `${API}/l7-mini`;
const STRONG = `${PLAN}/plan-strong`;
const CHAT = "agent:main:chat-lane-2";

function accounts(extra: Partial<AuthProfileStore> = {}): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      [`${API}:work`]: { type: "api_key", provider: API, key: "sk-work" }, // secret-scan-ok
      [`${API}:home`]: { type: "api_key", provider: API, key: "sk-home" }, // secret-scan-ok
      [`${PLAN}:key`]: { type: "api_key", provider: PLAN, key: "sk-plan" }, // secret-scan-ok
    },
    ...extra,
  };
}

/** Both of API's keys kept out of chat: its provider is kept out. */
const API_KEPT_OUT = { accountPlace: { [`${API}:work`]: "not_routable", [`${API}:home`]: "not_routable" } } as const;

function prime(): void {
  const rows = [API, PLAN].flatMap((provider) =>
    ["l7-flagship", "l7-tiny", "l7-mini", "l7-small", "l7-ungraded", "plan-strong", "plan-quick"].map(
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
    ]),
    signature: "router-chat-choosers-fixture",
  };
}

/** Store the accounts (and a table), then let the router read them afresh. */
function arrange(store: AuthProfileStore, table?: Parameters<typeof writeRoutingTable>[0]): void {
  saveAuthProfileStore(store);
  if (table) {
    writeRoutingTable(table);
  }
  resetModelPicksForTests();
  flushRouterCaches();
  prime();
}

function chainOf(route: ReturnType<typeof resolveRoute>): string[] {
  return [...(route.primary ? [`${route.primary.provider}/${route.primary.model}`] : []), ...route.fallbacks];
}

let restoreEnv: (() => void) | undefined;

beforeEach(() => {
  setLoggerOverride({ level: "silent" });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-chat-choosers-"));
  const stateDir = path.join(dir, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  const previous = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  restoreEnv = () => {
    if (previous === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = previous;
    }
  };
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  setProvidersDbPathForTests(path.join(dir, "providers.db"));
  for (const id of [API, PLAN]) {
    upsertProvider({ id, type: id, enabled: true, discovery: false }, "operator");
  }
});

afterEach(() => {
  restoreEnv?.();
  setRoutingDbPathForTests(null);
  setProvidersDbPathForTests(null);
  _routerInternals.primedCatalogForTests = null;
  resetModelPicksForTests();
  flushRouterCaches();
  setLoggerOverride(null);
  resetLogger();
});

describe("a pick by need asks the rule on the job's own account", () => {
  const job = (account: { provider: string; profileId?: string; model?: string }) =>
    resolveRoute({ cfg: {}, context: { need: "fast", account, attended: true } });

  it("never picks a cheap or fast model on a chat's kept-out key: the job runs on the chat's own model", () => {
    arrange(accounts(API_KEPT_OUT));
    const route = job({ provider: API, model: "l7-flagship" });
    expect(route.source).toBe("need");
    expect(chainOf(route)).toEqual([FLAGSHIP]);
    expect(route.needPick?.source).toBe("session-model");
  });

  it("picks on the key as before when it is not kept out", () => {
    arrange(accounts());
    const route = job({ provider: API, model: "l7-flagship" });
    expect(chainOf(route)).toEqual([MINI, FLAGSHIP]);
    expect(route.needPick?.source).toBe("catalogue");
  });

  // Frank, 2026-11-16: nothing that can bill is used automatically until the operator said yes for that use.
  it("never picks a model the operator allowed on a kept-out key that bills, and picks it once the key is allowed for chat", () => {
    arrange(accounts(API_KEPT_OUT));
    setModelSwitch("chat", MINI, "always");
    flushRouterCaches();
    prime();
    expect(chainOf(job({ provider: API, model: "l7-flagship" }))).toEqual([FLAGSHIP]);
    arrange(accounts({ accountPlace: { [`${API}:work`]: "routable", [`${API}:home`]: "routable" } }));
    const route = job({ provider: API, model: "l7-flagship" });
    expect(chainOf(route)[0]).toBe(MINI);
    expect(route.needPick?.source).toBe("catalogue");
  });

  it("judges the account the job names, not its provider's other accounts", () => {
    arrange(accounts({ accountPlace: { [`${API}:work`]: "not_routable" } }));
    const onWork = job({ provider: API, profileId: `${API}:work`, model: "l7-flagship" });
    expect(chainOf(onWork)).toEqual([FLAGSHIP]);
    expect(onWork.needPick?.source).toBe("session-model");
    const onHome = job({ provider: API, profileId: `${API}:home`, model: "l7-flagship" });
    expect(chainOf(onHome)).toEqual([MINI, FLAGSHIP]);
    expect(onHome.authProfile).toBe(`${API}:home`);
  });
});

describe("a quarantined model restored as a last resort asks the rule", () => {
  it("is not restored on a kept-out account", () => {
    arrange(accounts(API_KEPT_OUT), { default: { models: [STRONG, FLAGSHIP] } });
    markRouteModelUnavailable(API, "l7-flagship");
    flushRouterCaches();
    prime();
    const route = resolveRoute({ cfg: {}, context: {} });
    expect(chainOf(route)).toEqual([STRONG]);
    expect(route.restoredQuarantined).toBeUndefined();
  });

  it("is restored at the back on an account the rule lets serve", () => {
    arrange(accounts(), { default: { models: [STRONG, FLAGSHIP] } });
    markRouteModelUnavailable(API, "l7-flagship");
    flushRouterCaches();
    prime();
    const route = resolveRoute({ cfg: {}, context: {} });
    expect(chainOf(route)).toEqual([STRONG, FLAGSHIP]);
    expect(route.restoredQuarantined).toEqual([FLAGSHIP]);
  });

  it("is not restored when the operator blocked the model", () => {
    arrange(accounts(), { default: { models: [STRONG, FLAGSHIP] } });
    setModelSwitch("chat", FLAGSHIP, "never");
    markRouteModelUnavailable(API, "l7-flagship");
    flushRouterCaches();
    prime();
    expect(chainOf(resolveRoute({ cfg: {}, context: {} }))).toEqual([STRONG]);
  });

  describe("while the chat's pool can't be read", () => {
    /** The project's pool settings can't be read: a directory is not a database, so every read throws. */
    const poolUnread = () => {
      setPlayerOneDbPathForTests(process.env.PLAYER_ONE_STATE_DIR ?? null);
      const route = resolveRoute({ cfg: {}, context: {} });
      expect(route.poolStoreUnavailableFenced).toBe(true);
      return route;
    };

    afterEach(() => setPlayerOneDbPathForTests(null));

    it("is not restored to a stopped route", () => {
      arrange(accounts(), { default: { models: [FLAGSHIP] } });
      markRouteModelUnavailable(API, "l7-flagship");
      flushRouterCaches();
      prime();
      const route = poolUnread();
      expect(route).toMatchObject({
        source: "none",
        poolRefused: true,
        reason: ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL,
      });
      expect(route.primary).toBeUndefined();
      expect(route.restoredQuarantined).toBeUndefined();
    });

    it("is not restored behind a model that needs no sign-in", () => {
      const store = accounts();
      delete store.profiles[`${PLAN}:key`];
      arrange(store, { default: { models: [STRONG, FLAGSHIP] } });
      markRouteModelUnavailable(API, "l7-flagship");
      flushRouterCaches();
      prime();
      const route = poolUnread();
      expect(chainOf(route)).toEqual([STRONG]);
      expect(route.restoredQuarantined).toBeUndefined();
    });
  });
});

describe("a route written for one chat or one activation asks the rule", () => {
  const forChat = () => resolveRoute({ cfg: {}, context: { agentId: "main", sessionId: CHAT } });

  it("passes over an Auto pick's row on a kept-out account, and says why", async () => {
    arrange(accounts(API_KEPT_OUT));
    await setSessionRoute(CHAT, { auto: true, models: [FLAGSHIP, STRONG] });
    flushRouterCaches();
    prime();
    const route = forChat();
    expect(route.source).toBe("session");
    expect(chainOf(route)).toEqual([STRONG]);
    expect(route.dropped).toEqual([{ ref: FLAGSHIP, reason: "account_not_routable", wasPrimary: true }]);
  });

  it("passes over a named list's fallback on a kept-out account, as the walk would", async () => {
    arrange(accounts(API_KEPT_OUT), { lists: { mine: { models: [STRONG, FLAGSHIP] } } });
    await setSessionRoute(CHAT, { list: "mine" });
    flushRouterCaches();
    prime();
    const route = forChat();
    expect(chainOf(route)).toEqual([STRONG]);
    expect(route.dropped).toEqual([{ ref: FLAGSHIP, reason: "account_not_routable" }]);
  });

  it("keeps a blocked model the operator's route names first, and drops it as a fallback", async () => {
    arrange(accounts());
    setModelSwitch("chat", FLAGSHIP, "never");
    setModelSwitch("chat", MINI, "never");
    await setSessionRoute(CHAT, { models: [FLAGSHIP, STRONG, MINI] }, "operator");
    flushRouterCaches();
    prime();
    const route = forChat();
    expect(chainOf(route)).toEqual([FLAGSHIP, STRONG]);
    expect(route.dropped).toEqual([{ ref: MINI, reason: "model_not_routable" }]);
  });

  it("runs nothing outside routing from a route an agent set: a kept-out first row drops, and so does a blocked one", async () => {
    arrange(accounts(API_KEPT_OUT));
    await setSessionRoute(CHAT, { models: [FLAGSHIP, STRONG] });
    flushRouterCaches();
    prime();
    expect(chainOf(forChat())).toEqual([STRONG]);
    arrange(accounts());
    setModelSwitch("chat", MINI, "never");
    await setSessionRoute(CHAT, { models: [MINI, STRONG] });
    flushRouterCaches();
    prime();
    expect(chainOf(forChat())).toEqual([STRONG]);
  });

  it("runs the first row of the operator's route on a kept-out key, as a pin, and of one they confirmed or told", async () => {
    for (const setBy of ["operator", "confirmed", "told"] as const) {
      arrange(accounts(API_KEPT_OUT));
      await setSessionRoute(CHAT, { models: [FLAGSHIP, MINI, STRONG] }, setBy);
      flushRouterCaches();
      prime();
      const route = forChat();
      // The first row is the operator's pick; the rest are fallbacks, chosen by routing, and follow the rule.
      expect(chainOf(route), setBy).toEqual([FLAGSHIP, STRONG]);
      expect(route.dropped, setBy).toEqual([{ ref: MINI, reason: "account_not_routable" }]);
    }
  });

  it("judges an activation's rows the same way", () => {
    arrange(accounts(API_KEPT_OUT));
    activateRoute({ sessionKey: CHAT, use: { models: [STRONG, FLAGSHIP] }, owner: "test" });
    flushRouterCaches();
    prime();
    const route = forChat();
    expect(route.source).toBe("activation");
    expect(chainOf(route)).toEqual([STRONG]);
  });
});

describe("the implicit default asks the rule for each provider's lead", () => {
  it("never leads a kept-out provider whose keys bill with a model the operator allowed, until a key is allowed for chat", () => {
    const cfg = {
      models: { providers: { [API]: { models: [{ id: "l7-flagship", recommended: true }, { id: "l7-mini" }] } } },
    } as unknown as PlayerOneConfig;
    arrange(accounts(API_KEPT_OUT));
    setModelSwitch("chat", MINI, "always");
    flushRouterCaches();
    prime();
    const route = resolveRoute({ cfg, context: {} });
    expect(chainOf(route)).not.toContain(MINI);
    expect(chainOf(route)).not.toContain(FLAGSHIP);
    expect(route.dropped).toContainEqual({ ref: FLAGSHIP, reason: "account_not_routable" });
    arrange(accounts({ accountPlace: { [`${API}:work`]: "routable", [`${API}:home`]: "not_routable" } }));
    expect(chainOf(resolveRoute({ cfg, context: {} }))).toContain(FLAGSHIP);
  });
});

describe("an agent's own chain (a rule on the agent) asks the same rule as the default chain", () => {
  const agentRule = (models: string[]) => ({
    rules: [{ id: "agent-helper", when: [{ provider: "agent", value: "helper" }], use: { models } }],
  });
  const forHelper = () => resolveRoute({ cfg: {}, context: { agentId: "helper" } });

  it("passes over a kept-out row the operator did not allow, first row included, and runs it once allowed", () => {
    arrange(accounts(API_KEPT_OUT), agentRule([FLAGSHIP, STRONG]));
    const before = forHelper();
    expect(before.source).toBe("rule");
    expect(chainOf(before)).toEqual([STRONG]);
    expect(before.dropped).toEqual([{ ref: FLAGSHIP, reason: "account_not_routable", wasPrimary: true }]);
    // Allowing the model alone is not the yes for a key that bills (Frank, 2026-11-16): it waits for the operator's
    // OK, and runs once its key is allowed for chat (which allowing it on Agent Models now does as well).
    setModelSwitch("chat", FLAGSHIP, "always");
    flushRouterCaches();
    prime();
    expect(chainOf(forHelper())).toEqual([STRONG]);
    arrange(
      accounts({ accountPlace: { [`${API}:work`]: "routable", [`${API}:home`]: "not_routable" } }),
      agentRule([FLAGSHIP, STRONG]),
    );
    expect(chainOf(forHelper())).toEqual([FLAGSHIP, STRONG]);
  });

  it("never fails over to a kept-out row, and never leads with one for another agent", () => {
    arrange(accounts(API_KEPT_OUT), agentRule([STRONG, MINI]));
    expect(chainOf(forHelper())).toEqual([STRONG]);
    expect(chainOf(resolveRoute({ cfg: {}, context: { agentId: "main" } }))).not.toContain(MINI);
  });
});
