import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AutoModelRow } from "../../catalog/curated-models.js";
import { saveAuthProfileStore } from "../auth-profiles.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { autoModelChoices } from "../auto-model/candidates.js";
import { setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import { _routerInternals, autoProvidersInRoutingOrder, flushRouterCaches, resolveRoute } from "./router.js";
import { setModelSwitch, setRoutingDbPathForTests, writeRoutingTable } from "./store.js";

// The routing experience: a model the operator ALLOWED one by one is used
// automatically although its account is kept out of chat, and a model they
// BLOCKED on a subscription never is. Real provider ids, so the account kinds
// are the shipped catalogue's: a Claude sign-in is a subscription and a key bills per token.

const HOUR = 60 * 60 * 1000;

function store(extra: Partial<AuthProfileStore> = {}): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "anthropic:max": { type: "oauth", provider: "anthropic", access: "a", refresh: "r", expires: Date.now() + HOUR },
      "anthropic:work": { type: "api_key", provider: "anthropic", key: "sk-a" }, // secret-scan-ok
      "openai:key": { type: "api_key", provider: "openai", key: "sk-o" }, // secret-scan-ok
      "google:key": { type: "api_key", provider: "google", key: "sk-g" }, // secret-scan-ok
    },
    ...extra,
  };
}

function autoRow(provider: string, id: string): AutoModelRow {
  return {
    provider,
    id,
    name: `${id} on ${provider}`,
    vision: true,
    effort: { levels: ["low", "medium", "high"], native: "medium", default: "high" },
    grades: { global: null, provider: null },
  };
}

function chainOf(route: ReturnType<typeof resolveRoute>): string[] {
  return [...(route.primary ? [`${route.primary.provider}/${route.primary.model}`] : []), ...route.fallbacks];
}

describe("the router reads which accounts may be picked by themselves", () => {
  let restoreEnv: (() => void) | undefined;

  function prime(): void {
    _routerInternals.primedCatalogForTests = {
      known: new Set(["anthropic/flag-a", "openai/flag-o", "google/flag-g"]),
      capabilities: new Map(),
      contextWindows: new Map(),
      inputs: new Map(),
      firstModelByProvider: new Map([
        ["anthropic", "flag-a"],
        ["openai", "flag-o"],
        ["google", "flag-g"],
      ]),
      signature: "routable-accounts-fixture",
    };
  }

  function arrange(accounts: AuthProfileStore, table?: Parameters<typeof writeRoutingTable>[0]): void {
    saveAuthProfileStore(accounts);
    if (table) {
      writeRoutingTable(table);
    }
    flushRouterCaches();
    prime();
  }

  beforeEach(() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-routable-"));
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
    for (const id of ["anthropic", "openai", "google"]) {
      upsertProvider({ id, type: id, enabled: true, discovery: false }, "operator");
    }
  });

  afterEach(() => {
    restoreEnv?.();
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    _routerInternals.primedCatalogForTests = null;
    flushRouterCaches();
  });

  it("leads the implicit default with a kept-out provider's flagship only when the operator allowed it", () => {
    arrange(store({ accountPlace: { "openai:key": "not_routable", "google:key": "not_routable" } }));
    setModelSwitch("chat", "openai/flag-o", "always");
    flushRouterCaches();
    prime();
    const route = resolveRoute({ cfg: {}, context: {} });
    expect(chainOf(route)).toEqual(["anthropic/flag-a", "openai/flag-o"]);
    expect(route.dropped).toEqual([{ ref: "google/flag-g", reason: "account_not_routable" }]);
  });

  it("keeps an allowed model of a kept-out account in a chain the operator wrote, and drops its neighbour", () => {
    arrange(store({ accountPlace: { "openai:key": "not_routable", "google:key": "not_routable" } }), {
      default: { models: ["openai/flag-o", "google/flag-g", "anthropic/flag-a"] },
    });
    setModelSwitch("chat", "google/flag-g", "always");
    flushRouterCaches();
    prime();
    const route = resolveRoute({ cfg: {}, context: {} });
    expect(chainOf(route)).toEqual(["google/flag-g", "anthropic/flag-a"]);
    expect(route.dropped).toEqual([{ ref: "openai/flag-o", reason: "account_not_routable", wasPrimary: true }]);
  });

  it("never picks a model the operator blocked, even on a subscription's account", () => {
    arrange(store(), { default: { models: ["anthropic/flag-a", "openai/flag-o"] } });
    setModelSwitch("chat", "anthropic/flag-a", "never");
    flushRouterCaches();
    prime();
    const route = resolveRoute({ cfg: {}, context: {} });
    expect(chainOf(route)).toEqual(["openai/flag-o"]);
    expect(route.dropped).toEqual([{ ref: "anthropic/flag-a", reason: "model_not_routable", wasPrimary: true }]);
  });

  it("answers allowed before the account and the account before blocked, for one model", () => {
    // google is kept out; a model that is both blocked and allowed cannot exist (one switch), so allowed alone wins here.
    arrange(store({ accountPlace: { "google:key": "not_routable" } }), {
      default: { models: ["google/flag-g", "anthropic/flag-a"] },
    });
    expect(chainOf(resolveRoute({ cfg: {}, context: {} }))).toEqual(["anthropic/flag-a"]);
    setModelSwitch("chat", "google/flag-g", "always");
    flushRouterCaches();
    prime();
    expect(chainOf(resolveRoute({ cfg: {}, context: {} }))).toEqual(["google/flag-g", "anthropic/flag-a"]);
    setModelSwitch("chat", "google/flag-g", "never");
    flushRouterCaches();
    prime();
    expect(chainOf(resolveRoute({ cfg: {}, context: {} }))).toEqual(["anthropic/flag-a"]);
  });

  it("offers Auto the allowed model of a kept-out provider, and only that model", () => {
    arrange(store({ accountPlace: { "openai:key": "not_routable", "google:key": "not_routable" } }));
    const none = autoProvidersInRoutingOrder({});
    expect(none.providers).toEqual(["anthropic"]);
    expect([...none.keptOut].toSorted()).toEqual(["google", "openai"]);
    const choices = autoModelChoices({
      providers: none.providers,
      keptOutProviders: none.keptOut,
      allowed: new Set(["openai/flag-o"]),
      ignored: new Set(),
      kindOf: () => undefined,
      rowsOf: (provider) => [autoRow(provider, "flag-o"), autoRow(provider, "other")],
    });
    const keys = choices.flatMap((choice) => choice.rows.map((row) => `${row.provider}/${row.id}`));
    expect(keys).toContain("openai/flag-o");
    expect(keys).not.toContain("openai/other");
    expect(keys).not.toContain("google/flag-o");
    expect(keys).toContain("anthropic/other");
  });
});
