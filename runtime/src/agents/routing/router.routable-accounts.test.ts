import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";
import { saveAuthProfileStore } from "../auth-profiles.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { autoModelChoices } from "../auto-model/candidates.js";
import { setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import { _routerInternals, autoProvidersInRoutingOrder, flushRouterCaches, resolveRoute } from "./router.js";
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

  it("leaves a provider whose every account was placed out of the implicit default, and says so", () => {
    arrange(store({ accountPlace: { "openai:key": "not_routable", "google:key": "not_routable" } }));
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
    arrange(store({ accountPlace: { "openai:key": "routable", "google:key": "not_routable" } }));
    expect(chainOf(resolveRoute({ cfg: {}, context: {} }))).toEqual(["anthropic/flag-a", "openai/flag-o"]);
  });

  it("does not re-evaluate: a key with no stored place is routable whatever else is connected", () => {
    arrange(store());
    expect(chainOf(resolveRoute({ cfg: {}, context: {} }))).toEqual([
      "anthropic/flag-a",
      "openai/flag-o",
      "google/flag-g",
    ]);
  });

  it("drops a row of a provider placed out from a chain the operator wrote, first row included", () => {
    arrange(store({ accountPlace: { "google:key": "not_routable" } }), {
      default: { models: ["google/flag-g", "anthropic/flag-a", "openai/flag-o"] },
    });
    const route = resolveRoute({ cfg: {}, context: {} });
    expect(chainOf(route)).toEqual(["anthropic/flag-a", "openai/flag-o"]);
    expect(route.dropped).toEqual([{ ref: "google/flag-g", reason: "account_not_routable", wasPrimary: true }]);
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "keeps a provider that has a routable account even when its key was placed out",
    () => {
      arrange(store({ accountPlace: { "anthropic:work": "not_routable" } }), {
        default: { models: ["openai/flag-o", "anthropic/flag-a"] },
      });
      expect(chainOf(resolveRoute({ cfg: {}, context: {} }))).toEqual(["openai/flag-o", "anthropic/flag-a"]);
    },
  );

  it("names no model when every provider was placed out, and does not fall back to one", () => {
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
    const route = resolveRoute({ cfg: {}, context: {} });
    expect(route.primary).toBeUndefined();
    expect(route.source).toBe("none");
    expect(route.dropped?.every((row) => row.reason === "account_not_routable")).toBe(true);
    expect(route.dropped).toHaveLength(3);
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "still routes an instance whose accounts are only in the credential store (4.0.26), with the rule on top",
    () => {
      // No providers-store row and no config registration: the store is the connection.
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-routable-store-only-"));
      setProvidersDbPathForTests(path.join(dir, "providers.db"));
      arrange(store({ accountPlace: { "openai:key": "not_routable", "google:key": "not_routable" } }));
      const route = resolveRoute({ cfg: {}, context: {} });
      expect(route.source).not.toBe("none");
      expect(chainOf(route)).toEqual(["anthropic/flag-a"]);
      // Only a sign-in in the store: it is routed.
      arrange({
        version: 1,
        profiles: {
          "anthropic:max": {
            type: "oauth",
            provider: "anthropic",
            access: "a",
            refresh: "r",
            expires: Date.now() + HOUR,
          },
        },
      });
      expect(chainOf(resolveRoute({ cfg: {}, context: {} }))).toEqual(["anthropic/flag-a"]);
      // Only keys in the store, no place stored: every key's provider is routed, as before.
      arrange({
        version: 1,
        profiles: {
          "anthropic:work": { type: "api_key", provider: "anthropic", key: "sk-a" }, // secret-scan-ok
          "openai:key": { type: "api_key", provider: "openai", key: "sk-o" }, // secret-scan-ok
        },
      });
      expect(chainOf(resolveRoute({ cfg: {}, context: {} }))).toEqual(["anthropic/flag-a", "openai/flag-o"]);
    },
  );

  it("offers Auto the same providers the implicit default would, and none when none is routable", () => {
    // Auto's rows, as the router hands it the providers and the rule: one row per provider.
    const offered = (): string[] => {
      const auto = autoProvidersInRoutingOrder({});
      return autoModelChoices({
        providers: auto.providers,
        routable: auto.routable,
        ignored: new Set(),
        kindOf: () => undefined,
        rowsOf: (provider) => [
          {
            provider,
            id: `flag-${provider[0]}`,
            name: provider,
            vision: false,
            effort: { levels: ["medium"], native: "medium", default: "medium" },
            grades: { global: null, provider: null },
          },
        ],
      }).flatMap((choice) => choice.rows.map((row) => row.provider));
    };
    arrange(store({ accountPlace: { "openai:key": "not_routable", "google:key": "not_routable" } }));
    expect(offered()).toEqual(["anthropic"]);
    arrange(store({ accountPlace: { "openai:key": "routable", "google:key": "not_routable" } }));
    expect(offered()).toEqual(["anthropic", "openai"]);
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
    expect(offered()).toEqual([]);
  });
});
