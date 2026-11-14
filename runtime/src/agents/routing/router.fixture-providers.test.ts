import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEV_FAKE_PROVIDER_ID } from "../../canon/fixture-providers.js";
import { saveAuthProfileStore } from "../auth-profiles.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import { _routerInternals, autoProvidersInRoutingOrder, flushRouterCaches, resolveRoute } from "./router.js";
import { setModelSwitch, setRoutingDbPathForTests, writeRoutingTable } from "./store.js";

// The routing experience: a model the operator ALLOWED one by one is used
// automatically although its account is kept out of chat, and a model they
// BLOCKED on a subscription never is. Real provider ids, so the account kinds
// are the shipped catalogue's: a Claude sign-in is a subscription and a key bills per token.

const HOUR = 60 * 60 * 1000;
const FAKE = DEV_FAKE_PROVIDER_ID;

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

describe("the fixture providers in the router", () => {
  let restoreEnv: (() => void) | undefined;

  function prime(): void {
    _routerInternals.primedCatalogForTests = {
      known: new Set(["anthropic/flag-a", "openai/flag-o", "google/flag-g", `${FAKE}/echo-16k`, `${FAKE}/echo-32k`]),
      capabilities: new Map(),
      contextWindows: new Map(),
      inputs: new Map(),
      firstModelByProvider: new Map([
        ["anthropic", "flag-a"],
        ["openai", "flag-o"],
        ["google", "flag-g"],
        [FAKE, "echo-16k"],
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
    for (const id of ["anthropic", "openai", "google", FAKE]) {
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

  it("never leads the implicit default with a fixture provider, and serves it once the operator allows its model", () => {
    // The implicit default takes three providers: put the fixture where it would be taken if it were used.
    arrange(store(), { providerOrder: [FAKE] } as never);
    expect(chainOf(resolveRoute({ cfg: {}, context: {} }))).not.toContain(`${FAKE}/echo-16k`);
    setModelSwitch("chat", `${FAKE}/echo-16k`, "always");
    flushRouterCaches();
    prime();
    expect(chainOf(resolveRoute({ cfg: {}, context: {} }))).toContain(`${FAKE}/echo-16k`);
  });

  it("drops it from a chain the operator wrote, and serves it once the operator allows the model", () => {
    arrange(store(), { default: { models: [`${FAKE}/echo-16k`, "anthropic/flag-a"] } });
    expect(chainOf(resolveRoute({ cfg: {}, context: {} }))).toEqual(["anthropic/flag-a"]);
    setModelSwitch("chat", `${FAKE}/echo-16k`, "always");
    flushRouterCaches();
    prime();
    expect(chainOf(resolveRoute({ cfg: {}, context: {} }))).toEqual([`${FAKE}/echo-16k`, "anthropic/flag-a"]);
  });

  it("still serves the model a fake agent's own rule pins first, which is a choice on purpose", () => {
    arrange(store(), {
      rules: [
        {
          id: "agent-fake",
          enabled: true,
          when: [{ provider: "agent", value: "dev-fake-echo" }],
          use: { models: [`${FAKE}/echo-16k`] },
        },
      ],
    } as never);
    const route = resolveRoute({ cfg: {}, context: { agentId: "dev-fake-echo" } as never });
    expect(chainOf(route)[0]).toBe(`${FAKE}/echo-16k`);
  });

  it("offers Auto no fixture model", () => {
    arrange(store());
    const auto = autoProvidersInRoutingOrder({});
    expect(auto.routable({ provider: FAKE, model: "echo-16k" })).toBe(false);
    expect(auto.routable({ provider: "openai", model: "flag-o" })).toBe(true);
    setModelSwitch("chat", `${FAKE}/echo-16k`, "always");
    expect(autoProvidersInRoutingOrder({}).routable({ provider: FAKE, model: "echo-16k" })).toBe(true);
  });
});
