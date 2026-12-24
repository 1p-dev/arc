import { describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/types.player-one.js";
import {
  findConfigRouterLeftovers,
  removeConfigRouterLeftovers,
  retireRouterLeftovers,
  routerGroupRetired,
  type RetireRouterLeftoversDeps,
} from "./router-leftovers.js";
import type { AuthProfileStore } from "./types.js";

const keyRef = { source: "env", provider: "default", id: "SAMPLE_ROUTER_KEY" };

function storeWith(profiles: Record<string, unknown>): AuthProfileStore {
  return { version: 1, profiles } as unknown as AuthProfileStore;
}

/** A virtual account served through the router connection `connectionProfileId`. */
function served(provider: string, connectionProfileId: string) {
  return {
    type: "api_key",
    provider,
    keyRef,
    accountKind: "subscription",
    servedModels: ["sample-model"],
    servedKinds: ["chat"],
    via: { adapter: "cliproxy", connectionProfileId, prefix: "s1", ref: "sample-ref", label: "Sample account" },
  };
}

function movedStore(): AuthProfileStore {
  return storeWith({
    "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef },
    "cliproxy:kept": { type: "api_key", provider: "cliproxy", keyRef },
    "openai:via:cliproxy:moved": served("openai", "cliproxy:default"),
    "xai:via:cliproxy:other": served("xai", "cliproxy:second"),
  });
}

const migratedProfiles = new Map([
  ["cliproxy:moved", "openai:via:cliproxy:moved"],
  ["cliproxy:kept", "openai:via:cliproxy:kept"],
  ["cliproxy:second", "xai:via:cliproxy:second"],
  ["cliproxy:default", "openai:via:cliproxy:default"],
]);

function leftoverConfig(allow: string[] = ["telegram"]): PlayerOneConfig {
  const router = { provider: "cliproxy", mode: "api_key" };
  return {
    auth: {
      profiles: {
        "cliproxy:default": router,
        "cliproxy:moved": router,
        "cliproxy:kept": router,
        "cliproxy:second": router,
        "cliproxy:untouched": router,
        "openai:sample": { provider: "openai", mode: "api_key" },
      },
      order: { cliproxy: ["cliproxy:moved", "cliproxy:default"] },
    },
    plugins: {
      allow,
      entries: { cliproxy: { config: { baseUrl: "http://router.example.test/v1", api: "openai-completions" } } },
    },
  } as unknown as PlayerOneConfig;
}

describe("findConfigRouterLeftovers", () => {
  it("names only a moved registration that nothing else holds", () => {
    const found = findConfigRouterLeftovers(leftoverConfig(), { store: movedStore(), migratedProfiles });
    expect(found).toEqual({ stubIds: ["cliproxy:moved"], pluginKeys: ["baseUrl", "api"] });
  });

  it.each([[[]], [["cliproxy"]]])("leaves the plugin address alone when plugins.allow is %j", (allow) => {
    const found = findConfigRouterLeftovers(leftoverConfig(allow), { store: movedStore(), migratedProfiles });
    expect(found.pluginKeys).toEqual([]);
  });
});

describe("removeConfigRouterLeftovers", () => {
  it("removes the registration, its place in the order and the emptied plugin entry, once", () => {
    const config = leftoverConfig();
    const found = findConfigRouterLeftovers(config, { store: movedStore(), migratedProfiles });

    expect(removeConfigRouterLeftovers(config, found)).toBe(true);
    expect(config.auth?.profiles).not.toHaveProperty(["cliproxy:moved"]);
    expect(config.auth?.profiles).toHaveProperty(["cliproxy:default"]);
    expect(config.auth?.order).toEqual({ cliproxy: ["cliproxy:default"] });
    expect(config.plugins?.entries).not.toHaveProperty("cliproxy");
    expect(removeConfigRouterLeftovers(config, found)).toBe(false);
  });
});

describe("routerGroupRetired", () => {
  const retired = { store: movedStore(), migratedProfiles, migrationDone: true };

  it("holds once the move has finished on an install that had router accounts", () => {
    expect(routerGroupRetired(retired)).toBe(true);
  });

  it("does not hold before the move has finished", () => {
    expect(routerGroupRetired({ ...retired, migrationDone: false })).toBe(false);
  });

  it("does not hold on an install that had no router account to move", () => {
    expect(routerGroupRetired({ ...retired, migratedProfiles: new Map() })).toBe(false);
  });

  it("does not hold while a router account is still waiting to move", () => {
    const store = storeWith({
      "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef },
      "cliproxy:waiting": {
        type: "api_key",
        provider: "cliproxy",
        keyRef,
        metadata: { routerDerivedFrom: "cliproxy:default", routerPrefix: "s2" },
      },
    });
    expect(routerGroupRetired({ ...retired, store })).toBe(false);
  });
});

function harness(overrides: RetireRouterLeftoversDeps = {}) {
  const config = leftoverConfig();
  let order = ["cliproxy", "openai"];
  const log = { info: vi.fn(), warn: vi.fn() };
  const onChanged = vi.fn();
  const mutateConfig = vi.fn(async (mutator: (draft: PlayerOneConfig) => unknown) => mutator(config));
  const retargetRouting = async (mappers: { providerOrder: (current: string[]) => string[] | undefined }) => {
    const next = mappers.providerOrder(order);
    order = next ?? order;
    return { rolledBack: false, changes: next ? [{ kind: "provider-order" }] : [] };
  };
  const deps: RetireRouterLeftoversDeps = {
    log,
    onChanged,
    singleStore: () => true,
    loadStore: movedStore,
    storeLoadError: () => undefined,
    routingReadable: () => true,
    readMigratedProfiles: () => migratedProfiles,
    migrationDone: () => true,
    readProviderOrder: () => order,
    retargetRouting: retargetRouting as unknown as RetireRouterLeftoversDeps["retargetRouting"],
    mutateConfig: mutateConfig as unknown as RetireRouterLeftoversDeps["mutateConfig"],
    ...overrides,
  };
  return { config, deps, log, onChanged, mutateConfig, order: () => order };
}

describe("retireRouterLeftovers", () => {
  it("retires all three leftovers, logs the ids once and does nothing the second time", async () => {
    const run = harness();

    await expect(retireRouterLeftovers(run.deps)).resolves.toEqual({
      stubIds: ["cliproxy:moved"],
      pluginKeys: ["baseUrl", "api"],
      providerOrder: true,
    });
    expect(run.order()).toEqual(["openai"]);
    expect(run.log.info).toHaveBeenCalledTimes(1);
    expect(run.log.info.mock.calls[0]?.[0]).toContain("profiles=cliproxy:moved");

    await expect(retireRouterLeftovers(run.deps)).resolves.toEqual({
      stubIds: [],
      pluginKeys: [],
      providerOrder: false,
    });
    expect(run.log.info).toHaveBeenCalledTimes(1);
    expect(run.onChanged).toHaveBeenCalledTimes(1);
  });

  it("keeps every registration when agents have their own auth stores", async () => {
    const run = harness({ singleStore: () => false });

    await expect(retireRouterLeftovers(run.deps)).resolves.toMatchObject({ stubIds: [] });
    expect(run.config.auth?.profiles).toHaveProperty(["cliproxy:moved"]);
  });

  it("touches nothing when the auth store cannot be read", async () => {
    const run = harness({ storeLoadError: () => new Error("sample read failure") });

    await expect(retireRouterLeftovers(run.deps)).resolves.toEqual({
      stubIds: [],
      pluginKeys: [],
      providerOrder: false,
    });
    expect(run.mutateConfig).not.toHaveBeenCalled();
    expect(run.order()).toEqual(["cliproxy", "openai"]);
  });

  it("still takes the router out of the order when the config write is refused", async () => {
    const refused = vi.fn(async () => {
      throw new Error("sample refusal");
    });
    const run = harness({ mutateConfig: refused as unknown as RetireRouterLeftoversDeps["mutateConfig"] });

    await expect(retireRouterLeftovers(run.deps)).resolves.toEqual({
      stubIds: [],
      pluginKeys: [],
      providerOrder: true,
    });
    expect(run.log.warn.mock.calls[0]?.[0]).toContain("step=config");
  });

  it("removes no registration and leaves the order when the routing store cannot be read", async () => {
    const run = harness({ routingReadable: () => false });

    await expect(retireRouterLeftovers(run.deps)).resolves.toEqual({
      stubIds: [],
      pluginKeys: ["baseUrl", "api"],
      providerOrder: false,
    });
    expect(run.order()).toEqual(["cliproxy", "openai"]);
  });
});
