/**
 * Disconnect-time cleanup of migration redirects (`migrated_profiles`, `migrated_model_refs`) and
 * emptied virtual-account upstream routing rows (Acme Family 4.0.58 follow-up):
 * - Removing a router connection (`onboard.auth.remove` or `providers.delete`) prunes stale
 *   `migrated_profiles` and `migrated_model_refs` rows for the removed connection and its `:via:`
 *   accounts, and removes bare `<upstream>/*` routing rows for upstream providers left with zero
 *   accounts — so re-adding a client-key-only router does not redirect pins to dead `:via:` profiles.
 * - Fails closed whenever a direct upstream account or another router's `:via:` account still serves
 *   that upstream provider.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recheckAuthSingleStoreEnabled } from "../../agents/auth-profiles/paths.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../../agents/auth-profiles/store.js";
import { closeProvidersStore, setProvidersDbPathForTests, upsertProvider } from "../../agents/providers/store.js";
import {
  lookupMigratedModelRef,
  lookupMigratedProfile,
  readMigratedModelRefs,
  readMigratedProfiles,
  writeMigratedModelRefs,
  writeMigratedProfiles,
} from "../../agents/routing/migration-redirects.js";
import {
  closeRoutingStore,
  readModelSwitches,
  readRoutingTable,
  setModelSwitch,
  setRoutingDbPathForTests,
  writeRoutingTable,
} from "../../agents/routing/store.js";
import { PLAYER_ONE_CONFIG_FILENAME } from "../../canon/config-path.js";
import { resolvePlayerOneCanonicalAuthDir } from "../../canon/paths.js";
import { clearConfigCache, type PlayerOneConfig } from "../../config/config.js";
import { resolveMigratedSessionModelPin } from "../../sessions/migrated-model-pin.js";
import { ADMIN_SCOPE } from "../method-scopes.js";
import { GATEWAY_CLIENT_IDS } from "../protocol/client-info.js";
import type { GatewayClient } from "./types.js";

// Only the 1p.json read is real: the removal's empty-order check reads this test's own 1p.json, as it does live.
vi.mock("../../agents/providers/retarget/stores.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/providers/retarget/stores.js")>();
  return {
    liveRetargetStores: () => ({ readConfig: async () => await actual.liveRetargetStores().readConfig() }),
  };
});
vi.mock("../../agents/providers/retarget/retarget.js", async (importOriginal) => ({
  // The removal's empty-order check runs for real on this test's 1p.json.
  authOrderLeftEmpty: (await importOriginal<typeof import("../../agents/providers/retarget/retarget.js")>())
    .authOrderLeftEmpty,
  checkDisconnect: vi.fn(async () => ({ from: "", counts: {}, total: 0, references: [], unread: [], fingerprint: "" })),
  disconnectCountsLine: () => "",
  // The account check: nothing depends on the account in these tests.
  checkAccountDependents: vi.fn(async (_stores: unknown, ids: readonly string[]) => ({
    accounts: [...ids],
    counts: {},
    total: 0,
    references: [],
    unread: [],
    fingerprint: "",
  })),
  accountDependentsCountsLine: () => "",
  ACCOUNT_DEPENDENT_GROUPS: [],
}));
vi.mock("../../vault/provider-credentials.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../vault/provider-credentials.js")>()),
  deleteProviderVaultCredentials: vi.fn(async () => []),
}));
vi.mock("../../agents/auth-profiles/auth-config-patch.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/auth-config-patch.js")>()),
  // flushAuthCaches sends SIGUSR2 to process.pid, which terminates a Vitest worker without a handler.
  flushAuthCaches: vi.fn(),
}));
vi.mock("../../plugins/provider-runtime.runtime.js", () => ({
  resolveProviderDeviceSignInWithPlugin: vi.fn(async () => undefined),
  prepareProviderRuntimeAuth: vi.fn(async () => undefined),
  augmentModelCatalogWithProviderPlugins: vi.fn(async () => []),
}));
// The switched-off provider turn-on card reaches the plugin runtime for its notes; nothing here raises one.
vi.mock("../../plugins/runtime/index.js", () => ({ createPluginRuntime: vi.fn() }));
vi.mock("../../infra/provider-usage.load.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/provider-usage.load.js")>()),
  peekProviderUsageSnapshots: () => [],
}));
vi.mock("../../channels/plugins/index.js", () => ({
  listChannelPlugins: () => [],
}));
vi.mock("../../plugins/loader.js", async () => {
  const { createEmptyPluginRegistry } = await import("../../plugins/registry-empty.js");
  return {
    loadPlayerOnePlugins: () => createEmptyPluginRegistry(),
  };
});

const { onboardHandlers } = await import("./onboard.js");
const { providersHandlers } = await import("./providers.js");

let stateDir = "";
let canonicalAuthDir = "";
let configPath = "";
const savedEnv: Record<string, string | undefined> = {};

const ENV_KEYS = [
  "PLAYER_ONE_HOME",
  "PLAYER_ONE_STATE_DIR",
  "PLAYER_ONE_CONFIG_PATH",
  "PLAYER_ONE_AUTH_SINGLE_STORE",
  "PLAYER_ONE_AGENT_DIR",
] as const;

function makeOperatorClient(): GatewayClient {
  return {
    connect: {
      role: "operator",
      scopes: [ADMIN_SCOPE],
      client: { id: GATEWAY_CLIENT_IDS.WEBCHAT_UI, displayName: "Arc Web UI" },
    },
  } as unknown as GatewayClient;
}

function writeRawConfig(cfg: PlayerOneConfig): void {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
  clearConfigCache();
}

function writeAuthProfiles(profiles: Record<string, unknown>): void {
  fs.mkdirSync(canonicalAuthDir, { recursive: true });
  fs.writeFileSync(path.join(canonicalAuthDir, "auth-profiles.json"), JSON.stringify({ version: 1, profiles }), "utf8");
  clearRuntimeAuthProfileStoreSnapshots();
}

function makeVirtualAccount(params: {
  provider: string;
  adapter: string;
  connectionProfileId: string;
  prefix: string;
}): Record<string, unknown> {
  return {
    type: "api_key",
    provider: params.provider,
    key: "test-router-key", // secret-scan-ok
    accountKind: "subscription",
    servedModels: [],
    servedKinds: ["chat"],
    via: {
      adapter: params.adapter,
      connectionProfileId: params.connectionProfileId,
      prefix: params.prefix,
      ref: `auth-${params.prefix}`,
      label: "CLIProxyAPI",
    },
  };
}

async function callOnboardRemove(params: Record<string, unknown>) {
  let result: { ok: boolean; payload?: unknown; error?: unknown } = { ok: false };
  await onboardHandlers["onboard.auth.remove"]({
    params,
    respond: (ok, payload, error) => {
      result = { ok, payload, error };
    },
    client: makeOperatorClient(),
    context: {
      logGateway: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      broadcast: vi.fn(),
    } as never,
    req: {} as never,
    isWebchatConnect: () => false,
  });
  return result;
}

async function callProvidersDelete(params: Record<string, unknown>) {
  let result: { ok: boolean; payload?: unknown; error?: unknown } = { ok: false };
  await providersHandlers["providers.delete"]({
    params,
    respond: (ok, payload, error) => {
      result = { ok, payload, error };
    },
    client: makeOperatorClient(),
    context: {
      logGateway: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      broadcast: vi.fn(),
    } as never,
    req: {} as never,
    isWebchatConnect: () => false,
  });
  return result;
}

function seedMigratedRouterState(extra?: {
  directAnthropic?: boolean;
  secondRouter?: boolean;
  secondConnection?: boolean;
}): void {
  upsertProvider(
    {
      id: "cliproxy",
      type: "cliproxy",
      baseUrl: "http://127.0.0.1:8317/v1",
      api: "openai-completions",
      enabled: true,
      discovery: true,
    },
    "operator",
  );
  if (extra?.secondRouter) {
    upsertProvider(
      {
        id: "work-router",
        type: "cliproxy",
        baseUrl: "http://127.0.0.1:8318/v1",
        api: "openai-completions",
        enabled: true,
        discovery: true,
      },
      "operator",
    );
  }

  const profiles: Record<string, unknown> = {
    "cliproxy:default": { type: "api_key", provider: "cliproxy", key: "router-client-key" }, // secret-scan-ok
    "anthropic:via:cliproxy:a1": makeVirtualAccount({
      provider: "anthropic",
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:default",
      prefix: "a1",
    }),
    "openai-codex:via:cliproxy:a8": makeVirtualAccount({
      provider: "openai-codex",
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:default",
      prefix: "a8",
    }),
  };
  if (extra?.directAnthropic) {
    profiles["anthropic:direct"] = { type: "api_key", provider: "anthropic", key: "direct-key" }; // secret-scan-ok
  }
  if (extra?.secondRouter) {
    profiles["work-router:default"] = { type: "api_key", provider: "work-router", key: "work-key" }; // secret-scan-ok
    profiles["anthropic:via:cliproxy:b1"] = makeVirtualAccount({
      provider: "anthropic",
      adapter: "cliproxy",
      connectionProfileId: "work-router:default",
      prefix: "b1",
    });
  }
  if (extra?.secondConnection) {
    profiles["cliproxy:two"] = { type: "api_key", provider: "cliproxy", key: "router-two-key" }; // secret-scan-ok
    profiles["anthropic:via:cliproxy:a2"] = makeVirtualAccount({
      provider: "anthropic",
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:two",
      prefix: "a2",
    });
  }
  writeAuthProfiles(profiles);

  // Include a pre-existing credential-less 1p.json auth.profiles entry for openai-codex (Acme Family shape)
  // to verify it does not block cleaning emptied upstream routing rows.
  writeRawConfig({
    auth: {
      profiles: {
        "cliproxy:default": { provider: "cliproxy", mode: "api_key" },
        "anthropic:via:cliproxy:a1": { provider: "anthropic", mode: "api_key" },
        "openai-codex:via:cliproxy:a8": { provider: "openai-codex", mode: "api_key" },
        "openai-codex:default": { provider: "openai-codex", mode: "oauth" },
      },
    },
  });

  writeMigratedProfiles({
    "cliproxy:a1": "anthropic:via:cliproxy:a1",
    "cliproxy:a8": "openai-codex:via:cliproxy:a8",
    ...(extra?.secondRouter ? { "work-router:b1": "anthropic:via:cliproxy:b1" } : {}),
    ...(extra?.secondConnection ? { "cliproxy:a2": "anthropic:via:cliproxy:a2" } : {}),
  });
  writeMigratedModelRefs({
    "cliproxy/claude-haiku-5-5": "anthropic/claude-haiku-5-5@anthropic:via:cliproxy:a1",
    "cliproxy/a1/claude-haiku-5-5": "anthropic/claude-haiku-5-5@anthropic:via:cliproxy:a1",
    "cliproxy/claude-haiku-5-5@cliproxy:default": "anthropic/claude-haiku-5-5@anthropic:via:cliproxy:a1",
    "cliproxy/gpt-6-sol": "openai-codex/gpt-6-sol",
    ...(extra?.secondRouter
      ? { "work-router/claude-haiku-5-5": "anthropic/claude-haiku-5-5@anthropic:via:cliproxy:b1" }
      : {}),
    ...(extra?.secondConnection
      ? { "cliproxy/claude-haiku-5-5@cliproxy:two": "anthropic/claude-haiku-5-5@anthropic:via:cliproxy:a2" }
      : {}),
  });
  writeRoutingTable({
    default: {
      models: ["anthropic/claude-opus-5-5", "openai-codex/gpt-6-sol"],
    },
  });
  setModelSwitch("chat", "anthropic/claude-opus-5-5", "never");
}

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
  }
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "disconnect-router-migration-"));
  configPath = path.join(stateDir, PLAYER_ONE_CONFIG_FILENAME);
  process.env.PLAYER_ONE_HOME = stateDir;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "1";
  delete process.env.PLAYER_ONE_AGENT_DIR;
  recheckAuthSingleStoreEnabled();
  canonicalAuthDir = resolvePlayerOneCanonicalAuthDir();
  setProvidersDbPathForTests(path.join(stateDir, "providers.db"));
  setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
  clearConfigCache();
  clearRuntimeAuthProfileStoreSnapshots();
});

afterEach(() => {
  closeProvidersStore();
  setProvidersDbPathForTests(null);
  closeRoutingStore();
  setRoutingDbPathForTests(null);
  clearConfigCache();
  clearRuntimeAuthProfileStoreSnapshots();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = savedEnv[key];
    }
  }
  recheckAuthSingleStoreEnabled();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("router disconnect cleans migration redirects and emptied upstream routing rows", () => {
  it("onboard.auth.remove clears cliproxy migration redirects and emptied upstream default rows so a re-added router answers without stale redirects", async () => {
    seedMigratedRouterState();

    // Before disconnect, the seeded migration redirect rewrites cliproxy/claude-haiku-5-5 to a1.
    expect(
      resolveMigratedSessionModelPin({ providerOverride: "cliproxy", modelOverride: "claude-haiku-5-5" }),
    ).toMatchObject({
      afterProvider: "anthropic",
      afterModel: "claude-haiku-5-5@anthropic:via:cliproxy:a1",
      toRef: "anthropic/claude-haiku-5-5@anthropic:via:cliproxy:a1",
    });

    // First call returns config_entries_remove_confirm naming the 1p.json entries to remove.
    const first = await callOnboardRemove({ profileId: "cliproxy:default", removeDerivedCount: 2 });
    expect(first.ok).toBe(false);
    const details = (first.error as { details?: { configEntries?: string[] } } | undefined)?.details;
    expect(details?.configEntries?.length).toBeGreaterThan(0);

    const confirmed = await callOnboardRemove({
      profileId: "cliproxy:default",
      removeDerivedCount: 2,
      confirmConfigEntries: details?.configEntries,
    });
    expect(confirmed.ok).toBe(true);

    // Stale migration redirects are cleared so re-adding client-key-only cliproxy does not redirect to dead a1.
    expect(readMigratedProfiles().size).toBe(0);
    expect(readMigratedModelRefs().size).toBe(0);
    // Both emptied upstream providers (`anthropic`, `openai-codex`) are stripped from the default chain and switches.
    expect(readRoutingTable().default).toEqual({ models: [] });
    expect(readModelSwitches("chat").blocked).toEqual([]);

    // Simulate re-adding client-key-only cliproxy (no management key, no :via: accounts).
    upsertProvider(
      {
        id: "cliproxy",
        type: "cliproxy",
        baseUrl: "http://127.0.0.1:8317/v1",
        api: "openai-completions",
        enabled: true,
        discovery: true,
      },
      "operator",
    );
    writeAuthProfiles({
      "cliproxy:default": { type: "api_key", provider: "cliproxy", key: "readded-client-key" }, // secret-scan-ok
    });
    expect(
      resolveMigratedSessionModelPin({ providerOverride: "cliproxy", modelOverride: "claude-haiku-5-5" }),
    ).toBeUndefined();
  });

  it("providers.delete clears cliproxy migration redirects and emptied upstream default rows", async () => {
    seedMigratedRouterState();

    const first = await callProvidersDelete({ id: "cliproxy" });
    expect(first.ok).toBe(false);
    const details = (first.error as { details?: { configEntries?: string[] } } | undefined)?.details;
    expect(details?.configEntries?.length).toBeGreaterThan(0);

    const confirmed = await callProvidersDelete({
      id: "cliproxy",
      confirmConfigEntries: details?.configEntries,
    });
    expect(confirmed.ok).toBe(true);

    expect(readMigratedProfiles().size).toBe(0);
    expect(readMigratedModelRefs().size).toBe(0);
    expect(readRoutingTable().default).toEqual({ models: [] });
    expect(readModelSwitches("chat").blocked).toEqual([]);
    expect(
      resolveMigratedSessionModelPin({ providerOverride: "cliproxy", modelOverride: "claude-haiku-5-5" }),
    ).toBeUndefined();
  });

  it("fails closed for an upstream provider that still has a direct account while cleaning the emptied upstream", async () => {
    seedMigratedRouterState({ directAnthropic: true });
    writeMigratedModelRefs({
      "cliproxy/claude-sonnet-5-5": "anthropic/claude-sonnet-5-5",
    });

    const first = await callProvidersDelete({ id: "cliproxy" });
    const details = (first.error as { details?: { configEntries?: string[] } } | undefined)?.details;
    const confirmed = await callProvidersDelete({
      id: "cliproxy",
      confirmConfigEntries: details?.configEntries,
    });
    expect(confirmed.ok).toBe(true);

    // Dead :via: redirects and emptied openai-codex v1 bare redirect are gone; v1 bare anthropic redirect stays
    // because anthropic:direct still serves it (D-1201).
    expect(readMigratedProfiles().size).toBe(0);
    expect(lookupMigratedModelRef("cliproxy/claude-haiku-5-5")).toBeUndefined();
    expect(lookupMigratedModelRef("cliproxy/gpt-6-sol")).toBeUndefined();
    expect(lookupMigratedModelRef("cliproxy/claude-sonnet-5-5")).toBe("anthropic/claude-sonnet-5-5");
    expect(readRoutingTable().default).toEqual({ models: ["anthropic/claude-opus-5-5"] });
    expect(readModelSwitches("chat").blocked).toEqual(["anthropic/claude-opus-5-5"]);
  });

  it("fails closed when a second cliproxy-type router still serves an upstream and keeps the second router's redirects intact", async () => {
    seedMigratedRouterState({ secondRouter: true });

    const first = await callProvidersDelete({ id: "cliproxy" });
    const details = (first.error as { details?: { configEntries?: string[] } } | undefined)?.details;
    const confirmed = await callProvidersDelete({
      id: "cliproxy",
      confirmConfigEntries: details?.configEntries,
    });
    expect(confirmed.ok).toBe(true);

    // cliproxy's redirects are gone, while work-router's b1 redirects stay intact.
    expect(lookupMigratedProfile("cliproxy:a1")).toBeUndefined();
    expect(lookupMigratedProfile("cliproxy:a8")).toBeUndefined();
    expect(lookupMigratedModelRef("cliproxy/claude-haiku-5-5")).toBeUndefined();
    expect(lookupMigratedModelRef("cliproxy/gpt-6-sol")).toBeUndefined();
    expect(lookupMigratedProfile("work-router:b1")).toBe("anthropic:via:cliproxy:b1");
    expect(lookupMigratedModelRef("work-router/claude-haiku-5-5")).toBe(
      "anthropic/claude-haiku-5-5@anthropic:via:cliproxy:b1",
    );
    // anthropic stays (served by work-router's b1), openai-codex is removed (emptied).
    expect(readRoutingTable().default).toEqual({ models: ["anthropic/claude-opus-5-5"] });
  });

  it("non-last router connection removal prunes only that connection's redirects and emptied upstreams", async () => {
    seedMigratedRouterState({ secondConnection: true });

    // Removing cliproxy:default leaves cliproxy:two (which still serves anthropic via a2), while openai-codex is emptied.
    const removed = await callOnboardRemove({ profileId: "cliproxy:default", removeDerivedCount: 2 });
    expect(removed.ok).toBe(true);

    expect(lookupMigratedProfile("cliproxy:a1")).toBeUndefined();
    expect(lookupMigratedProfile("cliproxy:a8")).toBeUndefined();
    expect(lookupMigratedModelRef("cliproxy/claude-haiku-5-5")).toBeUndefined();
    expect(lookupMigratedModelRef("cliproxy/claude-haiku-5-5@cliproxy:default")).toBeUndefined();
    // Surviving connection's redirects stay intact.
    expect(lookupMigratedProfile("cliproxy:a2")).toBe("anthropic:via:cliproxy:a2");
    expect(lookupMigratedModelRef("cliproxy/claude-haiku-5-5@cliproxy:two")).toBe(
      "anthropic/claude-haiku-5-5@anthropic:via:cliproxy:a2",
    );
    // anthropic stays (a2 remains), openai-codex is removed (emptied).
    expect(readRoutingTable().default).toEqual({ models: ["anthropic/claude-opus-5-5"] });
  });

  it("plain first-connect control leaves routing table and pins untouched", () => {
    upsertProvider(
      {
        id: "cliproxy",
        type: "cliproxy",
        baseUrl: "http://127.0.0.1:8317/v1",
        api: "openai-completions",
        enabled: true,
        discovery: true,
      },
      "operator",
    );
    writeAuthProfiles({
      "cliproxy:default": { type: "api_key", provider: "cliproxy", key: "first-connect-key" }, // secret-scan-ok
    });
    writeRoutingTable({ default: { models: ["cliproxy/claude-haiku-5-5"] } });

    expect(
      resolveMigratedSessionModelPin({ providerOverride: "cliproxy", modelOverride: "claude-haiku-5-5" }),
    ).toBeUndefined();
    expect(readRoutingTable().default).toEqual({ models: ["cliproxy/claude-haiku-5-5"] });
  });
});
