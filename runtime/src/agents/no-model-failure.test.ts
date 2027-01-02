import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withStateDirEnv } from "../test-helpers/state-dir-env.js";
import { saveAuthProfileStore } from "./auth-profiles.js";
import { resolveAuthStorePath } from "./auth-profiles/paths.js";
import { clearRuntimeAuthProfileStoreSnapshots, ensureAuthProfileStore } from "./auth-profiles/store.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import {
  ACCOUNTS_UNREADABLE_MESSAGE,
  ACCOUNTS_UNREADABLE_TITLE,
  ALL_OFF_IN_ARC_MESSAGE,
  ALL_OFF_IN_ARC_TITLE,
  NO_ROUTABLE_MODEL_MESSAGE,
  NO_ROUTABLE_MODEL_TITLE,
} from "./model-fallback-failure.js";
import { runWithModelFallback } from "./model-fallback.js";
import {
  everyChatAccountOffInArc,
  noModelToRunOnFailure,
  poolWithoutChatAccountReason,
  routeIsEmptyBecauseNotRoutable,
} from "./no-model-failure.js";
import { setProvidersDbPathForTests, upsertProvider } from "./providers/store.js";
import { writeAccountPool } from "./routing/pools-store.js";
import { _routerInternals, flushRouterCaches, resolveProviderConnectivity, resolveRoute } from "./routing/router.js";
import { openRoutingStoreHandle, setRoutingDbPathForTests } from "./routing/store.js";

// Every connected account placed out of automatic use: routing names no model,
// does not fall back to one, and a turn that is not a person's pick (a job, a
// teammate, a channel) stops with a card that names the fix.

const KEYS_OUT: AuthProfileStore = {
  version: 1,
  profiles: {
    "anthropic:work": { type: "api_key", provider: "anthropic", key: "sk-a" }, // secret-scan-ok
    "openai:key": { type: "api_key", provider: "openai", key: "sk-o" }, // secret-scan-ok
  },
  accountPlace: { "anthropic:work": "not_routable", "openai:key": "not_routable" },
};

function prime(): void {
  _routerInternals.primedCatalogForTests = {
    known: new Set(["anthropic/flag-a", "openai/flag-o"]),
    capabilities: new Map(),
    contextWindows: new Map(),
    inputs: new Map(),
    firstModelByProvider: new Map([
      ["anthropic", "flag-a"],
      ["openai", "flag-o"],
    ]),
    signature: "no-model-fixture",
  };
}

describe("a turn with nothing routable to run on", () => {
  beforeEach(() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "no-model-"));
    setRoutingDbPathForTests(path.join(dir, "routing.db"));
    setProvidersDbPathForTests(path.join(dir, "providers.db"));
    for (const id of ["anthropic", "openai"]) {
      upsertProvider({ id, type: id, enabled: true, discovery: false }, "operator");
    }
    flushRouterCaches();
    prime();
  });

  afterEach(() => {
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    _routerInternals.primedCatalogForTests = null;
    flushRouterCaches();
  });

  it("names the fix, not a missing provider", async () => {
    await withStateDirEnv("no-model-state-", async () => {
      saveAuthProfileStore(KEYS_OUT);
      flushRouterCaches();
      prime();
      expect(routeIsEmptyBecauseNotRoutable({})).toBe(true);
      const failure = noModelToRunOnFailure({});
      expect(failure.presentation.title).toBe(NO_ROUTABLE_MODEL_TITLE);
      expect(failure.presentation.message).toBe(NO_ROUTABLE_MODEL_MESSAGE);
      expect(failure.presentation.message).toContain("Select a model");
    });
  });

  it("fails a walk that names no model with the same card, and tries nothing", async () => {
    await withStateDirEnv("no-model-walk-", async () => {
      saveAuthProfileStore(KEYS_OUT);
      flushRouterCaches();
      prime();
      let ran = 0;
      await expect(
        runWithModelFallback({
          cfg: {},
          provider: "",
          model: "",
          run: async () => {
            ran += 1;
            return "never";
          },
        }),
      ).rejects.toMatchObject({ presentation: { title: NO_ROUTABLE_MODEL_TITLE } });
      expect(ran).toBe(0);
    });
  });

  it("keeps the plain no-provider refusal when nothing is connected", async () => {
    await withStateDirEnv("no-model-none-", async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "no-model-empty-"));
      setProvidersDbPathForTests(path.join(dir, "providers.db"));
      saveAuthProfileStore({ version: 1, profiles: {} });
      flushRouterCaches();
      prime();
      expect(resolveProviderConnectivity({}).ids).toEqual([]);
      expect(routeIsEmptyBecauseNotRoutable({})).toBe(false);
      expect(noModelToRunOnFailure({}).presentation.title).not.toBe(NO_ROUTABLE_MODEL_TITLE);
    });
  });

  it("says the saved accounts can't be read, not that none is connected, and leaves the file as it is", async () => {
    await withStateDirEnv("no-model-unreadable-", async () => {
      saveAuthProfileStore(KEYS_OUT);
      const file = resolveAuthStorePath();
      const intact = fs.readFileSync(file, "utf8");
      fs.writeFileSync(file, "{ damaged", "utf8");
      clearRuntimeAuthProfileStoreSnapshots();
      flushRouterCaches();
      prime();
      const { presentation } = noModelToRunOnFailure({});
      expect(presentation.title).toBe(ACCOUNTS_UNREADABLE_TITLE);
      expect(presentation.message).toBe(ACCOUNTS_UNREADABLE_MESSAGE);
      expect(JSON.stringify(presentation)).not.toContain(file);
      expect(fs.readFileSync(file, "utf8")).toBe("{ damaged");

      fs.writeFileSync(file, intact, "utf8");
      clearRuntimeAuthProfileStoreSnapshots();
      flushRouterCaches();
      prime();
      expect(noModelToRunOnFailure({}).presentation.title).toBe(NO_ROUTABLE_MODEL_TITLE);
    });
  });

  it("says the saved accounts can't be read on a trial-only install when the store is damaged", async () => {
    await withStateDirEnv("no-model-trial-unreadable-", async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "no-model-trial-only-"));
      setProvidersDbPathForTests(path.join(dir, "providers.db"));
      upsertProvider(
        { id: "player-one-trial", type: "player-one-trial", enabled: true, discovery: false },
        "plan-check",
      );
      saveAuthProfileStore({
        version: 1,
        profiles: {
          "player-one-trial:plan-free-trial": {
            type: "api_key",
            provider: "player-one-trial",
            key: "sk-trial-fixture", // secret-scan-ok: inert fixture
          },
        },
      });
      const file = resolveAuthStorePath();
      const intact = fs.readFileSync(file, "utf8");
      fs.writeFileSync(file, "{ damaged", "utf8");
      clearRuntimeAuthProfileStoreSnapshots();
      flushRouterCaches();
      try {
        const route = resolveRoute({ cfg: {}, context: {} });
        expect(route.source).toBe("none");
        const { presentation } = noModelToRunOnFailure({}, route);
        expect(presentation.title).toBe(ACCOUNTS_UNREADABLE_TITLE);
        expect(presentation.message).toBe(ACCOUNTS_UNREADABLE_MESSAGE);
      } finally {
        fs.writeFileSync(file, intact, "utf8");
        clearRuntimeAuthProfileStoreSnapshots();
        ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
        flushRouterCaches();
      }
    });
  });

  it("serves a model the person picked (a pin) on a provider whose accounts are all placed out", async () => {
    await withStateDirEnv("no-model-pin-", async ({ stateDir }) => {
      saveAuthProfileStore(KEYS_OUT);
      const agentDir = path.join(stateDir, "agent");
      fs.mkdirSync(agentDir, { recursive: true });
      saveAuthProfileStore(KEYS_OUT, agentDir);
      flushRouterCaches();
      prime();
      const tried: string[] = [];
      const result = await runWithModelFallback({
        cfg: {},
        provider: "anthropic",
        model: "flag-a",
        agentDir,
        run: async (provider, model) => {
          tried.push(`${provider}/${model}`);
          return "served";
        },
      });
      expect(result.result).toBe("served");
      expect(tried).toEqual(["anthropic/flag-a"]);
    });
  });

  describe("when every account that can chat is off in Arc", () => {
    const OFF = { allowed: false, by: "operator", at: "2026-12-31T00:00:00.000Z" } as const;
    const ON = { allowed: true, by: "operator", at: "2026-12-31T00:00:00.000Z" } as const;
    const store = (over: Partial<AuthProfileStore>): AuthProfileStore => ({
      version: 1,
      profiles: KEYS_OUT.profiles,
      accountPlace: KEYS_OUT.accountPlace,
      arcUse: { "anthropic:work": OFF, "openai:key": OFF },
      ...over,
    });

    it("says every account is off in Arc, and asks no model", async () => {
      await withStateDirEnv("no-model-all-off-", async () => {
        saveAuthProfileStore(store({}));
        flushRouterCaches();
        prime();
        const { presentation } = noModelToRunOnFailure({});
        expect(presentation.title).toBe(ALL_OFF_IN_ARC_TITLE);
        expect(presentation.message).toBe(ALL_OFF_IN_ARC_MESSAGE);
        expect(presentation.action).toEqual({ label: "Review accounts", path: "/admin/accounts" });
        expect(presentation.noAnswer?.cause).toEqual({ reason: "all_off_in_arc" });
        let ran = 0;
        await expect(
          runWithModelFallback({
            cfg: {},
            provider: "",
            model: "",
            run: async () => {
              ran += 1;
              return "never";
            },
          }),
        ).rejects.toMatchObject({ presentation: { title: ALL_OFF_IN_ARC_TITLE } });
        expect(ran).toBe(0);
      });
    });

    describe("a router's connection and its copies", () => {
      // The Use in Arc switch lives on each copy; the connection carries none, and a setting stored on it is ignored.
      const copy = (ref: string) => ({
        type: "api_key" as const,
        provider: "anthropic",
        key: "sk-router", // secret-scan-ok: inert fixture
        accountKind: "subscription" as const,
        servedModels: ["flag-a"],
        servedKinds: ["chat" as const],
        via: { adapter: "cliproxy", connectionProfileId: "cliproxy:default", prefix: ref, ref, label: "Router" },
      });
      const routerStore = (copyB: typeof OFF | typeof ON): AuthProfileStore => ({
        version: 1,
        profiles: {
          "cliproxy:default": { type: "api_key", provider: "cliproxy", key: "sk-router" }, // secret-scan-ok
          "anthropic:copy-a": copy("a"),
          "anthropic:copy-b": copy("b"),
        },
        arcUse: { "cliproxy:default": ON, "anthropic:copy-a": OFF, "anthropic:copy-b": copyB },
      });

      it("counts the copies, so every copy off is every chat account off", async () => {
        await withStateDirEnv("no-model-router-all-off-", async () => {
          saveAuthProfileStore(routerStore(OFF));
          expect(everyChatAccountOffInArc()).toBe(true);
        });
      });

      it("is not every account off when one copy is on", async () => {
        await withStateDirEnv("no-model-router-one-copy-on-", async () => {
          saveAuthProfileStore(routerStore(ON));
          expect(everyChatAccountOffInArc()).toBe(false);
        });
      });
    });

    it("keeps today's card when one account is on in another pool", async () => {
      await withStateDirEnv("no-model-one-on-other-pool-", async () => {
        saveAuthProfileStore(
          store({
            arcUse: { "anthropic:work": OFF, "openai:key": ON },
            accountPlace: { "anthropic:work": "not_routable" },
          }),
        );
        for (const [id, name, accountOrder, isDefault] of [
          ["default", "Default Pool", ["anthropic:work"], true],
          ["pool-2", "Pool #2", ["openai:key"], false],
        ] as const) {
          writeAccountPool({ id, name, isDefault, accountOrder: [...accountOrder], strategy: { kind: "inherit" } });
        }
        flushRouterCaches();
        prime();
        const { presentation } = noModelToRunOnFailure({}, resolveRoute({ cfg: {}, context: {} }));
        expect(presentation.title).toBe(NO_ROUTABLE_MODEL_TITLE);
        expect(presentation.noAnswer?.cause).toEqual({ reason: "all_only_when_picked" });
      });
    });

    it("keeps today's card when the account left on is used only when picked", async () => {
      await withStateDirEnv("no-model-one-picked-only-", async () => {
        // The same set-up as the first case; only the second account's Use in Arc switch differs.
        saveAuthProfileStore(store({ arcUse: { "anthropic:work": OFF, "openai:key": ON } }));
        flushRouterCaches();
        prime();
        const { presentation } = noModelToRunOnFailure({});
        expect(presentation.title).toBe(NO_ROUTABLE_MODEL_TITLE);
        expect(presentation.noAnswer?.cause).toEqual({ reason: "all_only_when_picked" });
      });
    });
  });

  describe("when Default Pool holds no account that can chat", () => {
    const pools = (defaultOrder: string[], otherOrder: string[]) => {
      writeAccountPool({
        id: "default",
        name: "Default Pool",
        isDefault: true,
        accountOrder: defaultOrder,
        strategy: { kind: "inherit" },
      });
      writeAccountPool({
        id: "pool-2",
        name: "Pool #2",
        isDefault: false,
        accountOrder: otherOrder,
        strategy: { kind: "inherit" },
      });
      flushRouterCaches();
      prime();
    };
    const routed = () => resolveRoute({ cfg: {}, context: {} });

    it("says the pool is empty and what to do, not that a model has to be selected", async () => {
      await withStateDirEnv("no-model-empty-pool-", async () => {
        saveAuthProfileStore({ version: 1, profiles: KEYS_OUT.profiles });
        pools([], ["anthropic:work", "openai:key"]);
        const route = routed();
        expect(route.source).toBe("none");

        const told = noModelToRunOnFailure({}, route).presentation;
        expect(told.title).toBe("No account can answer");
        expect(told.message).toBe(
          'Account pool "Default Pool" has no accounts configured for chat. Add an account to that pool or choose another pool.',
        );
        expect(told.remedy).toContain("add an account to that pool or choose another pool");
        expect(told.noAnswer?.cause).toEqual({
          reason: "pool_no_chat_account",
          pool: "Default Pool",
          poolId: "default",
        });
      });
    });

    it("says the pool's account list can't be read and how to repair it, not that the pool is empty", async () => {
      await withStateDirEnv("no-model-damaged-pool-", async () => {
        saveAuthProfileStore({ version: 1, profiles: KEYS_OUT.profiles });
        pools(["anthropic:work", "openai:key"], []);
        const handle = openRoutingStoreHandle()!;
        handle.db.prepare("UPDATE account_pools SET account_order_json = ? WHERE id = ?").run("{bad", "default");
        handle.bump();
        flushRouterCaches();
        prime();

        const told = noModelToRunOnFailure({}, routed()).presentation;
        expect(told.message).toContain('Could not read which accounts are in account pool "Default Pool"');
        expect(told.message).not.toContain("has no accounts configured");
        expect(told.remedy).toContain("open the pool under Admin → Accounts & Pools to repair it");
        expect(told.noAnswer?.cause).toEqual({ reason: "pools_unreadable" });
      });
    });

    it("names the accounts, not the pool, when neither can be read", async () => {
      await withStateDirEnv("no-model-damaged-both-", async () => {
        saveAuthProfileStore({ version: 1, profiles: KEYS_OUT.profiles });
        pools(["anthropic:work", "openai:key"], []);
        const handle = openRoutingStoreHandle()!;
        handle.db.prepare("UPDATE account_pools SET account_order_json = ? WHERE id = ?").run("{bad", "default");
        handle.bump();
        const intact = fs.readFileSync(resolveAuthStorePath(), "utf8");
        fs.writeFileSync(resolveAuthStorePath(), "{ damaged", "utf8");
        clearRuntimeAuthProfileStoreSnapshots();
        flushRouterCaches();
        prime();
        const route = routed();
        expect(poolWithoutChatAccountReason(route)).toBeUndefined();
        expect(noModelToRunOnFailure({}, route).presentation.title).toBe(ACCOUNTS_UNREADABLE_TITLE);

        // Read once more when it is whole again, so the next case doesn't start on the damaged file's error.
        fs.writeFileSync(resolveAuthStorePath(), intact, "utf8");
        clearRuntimeAuthProfileStoreSnapshots();
        expect(noModelToRunOnFailure({}, route).presentation.title).not.toBe(ACCOUNTS_UNREADABLE_TITLE);
      });
    });

    it("still says to select a model when the pool's accounts are used only when picked", async () => {
      await withStateDirEnv("no-model-picked-only-pool-", async () => {
        saveAuthProfileStore(KEYS_OUT);
        pools(["anthropic:work", "openai:key"], []);
        const route = routed();
        expect(route.source).toBe("none");
        expect(noModelToRunOnFailure({}, route).presentation.title).toBe(NO_ROUTABLE_MODEL_TITLE);
      });
    });

    it("still says to connect a provider when no account can chat in any pool", async () => {
      await withStateDirEnv("no-model-no-account-", async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "no-model-no-account-"));
        setProvidersDbPathForTests(path.join(dir, "providers.db"));
        saveAuthProfileStore({ version: 1, profiles: {} });
        pools([], []);
        expect(noModelToRunOnFailure({}, routed()).presentation.title).toBe("No model provider is connected");
      });
    });
  });
});
