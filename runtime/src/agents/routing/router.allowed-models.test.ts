import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";
import type { AutoModelRow } from "../../catalog/curated-models.js";
import { saveAuthProfileStore } from "../auth-profiles.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { autoModelChoices } from "../auto-model/candidates.js";
import { setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import { _routerInternals, autoProvidersInRoutingOrder, flushRouterCaches, resolveRoute } from "./router.js";
import { setModelSwitch, setRoutingDbPathForTests, writeRoutingTable } from "./store.js";

// The routing experience: a model the operator ALLOWED one by one is used
// automatically although its account is kept out of chat, as long as that
// account cannot bill; one on a kept-out key waits for the operator's OK until
// the key is allowed for chat (Frank, 2026-11-16). A model they BLOCKED on a
// subscription never is. Real provider ids, so the account kinds are the
// shipped catalogue's: a Claude sign-in is a subscription and a key bills per token.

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

  it("never leads the implicit default with a kept-out key's flagship the operator allowed, until the key is allowed for chat", () => {
    arrange(store({ accountPlace: { "openai:key": "not_routable", "google:key": "not_routable" } }));
    setModelSwitch("chat", "openai/flag-o", "always");
    flushRouterCaches();
    prime();
    const held = resolveRoute({ cfg: {}, context: {} });
    expect(chainOf(held)).toEqual(["anthropic/flag-a"]);
    // The drop says the row waits for the operator's OK, so the substitution card says so too (drop-reason.ts).
    expect(held.dropped).toContainEqual({ ref: "openai/flag-o", reason: "account_not_routable", needsOk: true });
    arrange(store({ accountPlace: { "openai:key": "routable", "google:key": "not_routable" } }));
    const route = resolveRoute({ cfg: {}, context: {} });
    expect(chainOf(route)).toEqual(["anthropic/flag-a", "openai/flag-o"]);
    expect(route.dropped).toEqual([{ ref: "google/flag-g", reason: "account_not_routable" }]);
  });

  it("drops an allowed model of a kept-out key from a chain the operator wrote, and keeps it once the key is allowed", () => {
    const table = { default: { models: ["openai/flag-o", "google/flag-g", "anthropic/flag-a"] } };
    arrange(store({ accountPlace: { "openai:key": "not_routable", "google:key": "not_routable" } }), table);
    setModelSwitch("chat", "google/flag-g", "always");
    flushRouterCaches();
    prime();
    expect(chainOf(resolveRoute({ cfg: {}, context: {} }))).toEqual(["anthropic/flag-a"]);
    arrange(store({ accountPlace: { "openai:key": "not_routable", "google:key": "routable" } }), table);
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

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "answers allowed before the account and the account before blocked, for one model on a plan kept out of chat",
    () => {
      // The Claude sign-in alone, kept out of chat: in the plan, so allowing a model lifts it. A model that is both
      // blocked and allowed cannot exist (one switch), so allowed alone wins here.
      const signIn = store().profiles["anthropic:max"];
      arrange(
        {
          version: 1,
          profiles: { "anthropic:max": signIn, "google:key": store().profiles["google:key"] },
          accountPlace: { "anthropic:max": "not_routable" },
        },
        { default: { models: ["anthropic/flag-a", "google/flag-g"] } },
      );
      expect(chainOf(resolveRoute({ cfg: {}, context: {} }))).toEqual(["google/flag-g"]);
      setModelSwitch("chat", "anthropic/flag-a", "always");
      flushRouterCaches();
      prime();
      expect(chainOf(resolveRoute({ cfg: {}, context: {} }))).toEqual(["anthropic/flag-a", "google/flag-g"]);
      setModelSwitch("chat", "anthropic/flag-a", "never");
      flushRouterCaches();
      prime();
      expect(chainOf(resolveRoute({ cfg: {}, context: {} }))).toEqual(["google/flag-g"]);
    },
  );

  it("never offers Auto an allowed model of a kept-out key, and offers it once the key is allowed for chat", () => {
    const offered = () => {
      const auto = autoProvidersInRoutingOrder({});
      return autoModelChoices({
        providers: auto.providers,
        routable: auto.routable,
        ignored: new Set(),
        kindOf: () => undefined,
        rowsOf: (provider) => [autoRow(provider, "flag-o"), autoRow(provider, "other")],
      }).flatMap((choice) => choice.rows.map((row) => `${row.provider}/${row.id}`));
    };
    arrange(store({ accountPlace: { "openai:key": "not_routable", "google:key": "not_routable" } }));
    setModelSwitch("chat", "openai/flag-o", "always");
    flushRouterCaches();
    prime();
    const held = offered();
    expect(held).not.toContain("openai/flag-o");
    expect(held).not.toContain("google/flag-o");
    expect(held).toContain("anthropic/other");
    arrange(store({ accountPlace: { "openai:key": "routable", "google:key": "not_routable" } }));
    expect(offered()).toContain("openai/flag-o");
  });
});
