import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { saveAuthProfileStore } from "../auth-profiles.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import { _routerInternals, connectedProvidersInRoutingOrder, flushRouterCaches, resolveRoute } from "./router.js";
import { setRoutingDbPathForTests, writeRoutingTable } from "./store.js";

// Routable model lists, phase 1: what the router picks by itself leaves out a
// provider whose every account is kept out of automatic use, and what the
// operator wrote into a chain keeps its key. Real provider ids, so the account
// kinds are the shipped catalogue's: a Claude sign-in is a subscription and a
// key bills per token.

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

  it("leaves a key's provider out of the implicit default while a subscription serves chat, and says so", () => {
    arrange(store());
    const route = resolveRoute({ cfg: {}, context: {} });
    expect(chainOf(route)).toEqual(["anthropic/flag-a"]);
    expect(route.dropped).toEqual(
      expect.arrayContaining([
        { ref: "openai/flag-o", reason: "account_not_routable" },
        { ref: "google/flag-g", reason: "account_not_routable" },
      ]),
    );
  });

  it("puts the provider back once the operator places its key routable", () => {
    arrange(store({ accountPlace: { "openai:key": "routable" } }));
    expect(chainOf(resolveRoute({ cfg: {}, context: {} }))).toEqual(["anthropic/flag-a", "openai/flag-o"]);
  });

  it("keeps the rows the operator wrote into the default chain, since no plan account of those providers serves them", () => {
    arrange(store(), { default: { models: ["anthropic/flag-a", "openai/flag-o", "google/flag-g"] } });
    const route = resolveRoute({ cfg: {}, context: {} });
    expect(route.source).toBe("default");
    expect(chainOf(route)).toEqual(["anthropic/flag-a", "openai/flag-o", "google/flag-g"]);
    expect(route.dropped ?? []).toEqual([]);
  });

  it("drops a failover row whose provider has no routable account, and keeps the same row as the first (a choice on purpose)", () => {
    const placedOut = store({ accountPlace: { "google:key": "not_routable" } });
    arrange(placedOut, { default: { models: ["anthropic/flag-a", "google/flag-g"] } });
    const asFallback = resolveRoute({ cfg: {}, context: {} });
    expect(chainOf(asFallback)).toEqual(["anthropic/flag-a"]);
    expect(asFallback.dropped).toEqual([{ ref: "google/flag-g", reason: "account_not_routable" }]);

    arrange(placedOut, { default: { models: ["google/flag-g", "anthropic/flag-a"] } });
    const asFirst = resolveRoute({ cfg: {}, context: {} });
    expect(chainOf(asFirst)).toEqual(["google/flag-g", "anthropic/flag-a"]);
  });

  it("keeps a provider that has a routable account even when its key is kept out", () => {
    // Anthropic has a subscription and a key; the key is out, the provider is in.
    arrange(store({ accountPlace: { "anthropic:work": "not_routable" } }), {
      default: { models: ["openai/flag-o", "anthropic/flag-a"] },
    });
    expect(chainOf(resolveRoute({ cfg: {}, context: {} }))).toEqual(["openai/flag-o", "anthropic/flag-a"]);
  });

  it("falls back to every provider when none has an account that may be picked by itself", () => {
    arrange(
      store({
        accountPlace: {
          "anthropic:max": "not_routable",
          "anthropic:work": "not_routable",
          "openai:key": "not_routable",
          "google:key": "not_routable",
        },
      }),
    );
    expect(chainOf(resolveRoute({ cfg: {}, context: {} })).length).toBe(3);
  });

  it("still routes an instance whose accounts are only in the credential store (4.0.26), keeping the key's provider out beside a subscription", () => {
    // No providers-store row and no config registration: the store is the connection.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-routable-store-only-"));
    setProvidersDbPathForTests(path.join(dir, "providers.db"));
    arrange(store());
    const route = resolveRoute({ cfg: {}, context: {} });
    expect(route.source).not.toBe("none");
    expect(chainOf(route)).toEqual(["anthropic/flag-a"]);
    // Only a sign-in in the store: it is routed, and nothing is kept out.
    arrange({
      version: 1,
      profiles: {
        "anthropic:max": { type: "oauth", provider: "anthropic", access: "a", refresh: "r", expires: Date.now() + HOUR },
      },
    });
    expect(chainOf(resolveRoute({ cfg: {}, context: {} }))).toEqual(["anthropic/flag-a"]);
    // Only keys in the store: every key's provider is routed, as before.
    arrange({
      version: 1,
      profiles: {
        "anthropic:work": { type: "api_key", provider: "anthropic", key: "sk-a" }, // secret-scan-ok
        "openai:key": { type: "api_key", provider: "openai", key: "sk-o" }, // secret-scan-ok
      },
    });
    expect(chainOf(resolveRoute({ cfg: {}, context: {} }))).toEqual(["anthropic/flag-a", "openai/flag-o"]);
  });

  it("offers Auto the same providers the implicit default would", () => {
    arrange(store());
    expect(connectedProvidersInRoutingOrder({})).toEqual(["anthropic"]);
    arrange(store({ accountPlace: { "openai:key": "routable" } }));
    expect(connectedProvidersInRoutingOrder({})).toEqual(["anthropic", "openai"]);
  });
});
