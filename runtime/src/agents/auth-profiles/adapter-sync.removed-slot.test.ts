import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCliProxyVirtualAccountAdapter } from "../../../extensions/cliproxy/src/virtual-account-adapter.js";
import type { PlayerOneConfig } from "../../config/config.js";
import {
  readEffectiveHarnessListedAccounts,
  resolveEffectiveHarnessPool,
} from "../../gateway/harness-pool/effective-pool.js";
import { readHarnessPoolRecord } from "../../gateway/harness-pool/list-store.js";
import {
  isLegacyHarnessListCustomized,
  REMOVED_ACCOUNT_HARNESS_POOL_ID,
  resolveHarnessBoundPool,
} from "../../gateway/harness-pool/pool-binding.js";
import { formatRouterReplaceConfirmMessage } from "../../gateway/server-methods/providers-router-replace.js";
import { resolveOutboundTransport } from "../providers/outbound-transport.js";
import { closeProvidersStore, deleteProvider, setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
  type AdapterAccountListing,
  type AdapterConnectionContext,
  type VirtualAccountAdapter,
  type VirtualAccountSnapshot,
} from "../providers/virtual-account-adapter.js";
import { DEFAULT_ACCOUNT_POOL_ID, writeAccountPool } from "../routing/pools-store.js";
import { removedDirectSessionPin } from "../routing/removed-account-refusal.js";
import {
  ADAPTER_ACCOUNT_HIGH_WATER_KEY,
  REMOVED_ACCOUNT_IDENTITIES_KEY,
  readAdapterAccountHighWater,
  readPendingRouterDrops,
  readRemovedAccounts,
  recordRemovedAccounts,
  ROUTER_DROP_CONFIRM_MS,
} from "../routing/removed-accounts.js";
import { flushRouterCaches, resolveRoute } from "../routing/router.js";
import {
  closeRoutingStore,
  openRoutingStoreHandle,
  setRoutingDbPathForTests,
  writeHarnessPoolValue,
  writeRoutingTable,
} from "../routing/store.js";
import { planAdapterAccountNames } from "./adapter-naming.js";
import { syncAdapterAccounts } from "./adapter-sync.js";
import { recheckAuthSingleStoreEnabled, resolveAuthStorePath } from "./paths.js";
import { deleteAuthProfile, deleteAuthProfilesForProvider } from "./profiles.js";
import { clearRuntimeAuthProfileStoreSnapshots, ensureAuthProfileStore, saveAuthProfileStore } from "./store.js";

const NOW = Date.UTC(2026, 11, 22, 5, 0, 0);
const KEY_REF = { source: "vault" as const, provider: "vault", id: "cliproxy-client-key" };

function makeSnapshot(params: { ref: string; prefix: string }): VirtualAccountSnapshot {
  return {
    provider: "anthropic",
    accountKind: "subscription",
    ref: params.ref,
    prefix: params.prefix,
    servedModels: ["claude-sonnet-5-5"],
    servedKinds: ["chat"],
    display: { status: "active" },
    label: "CLIProxyAPI",
    observedAt: NOW,
  };
}

function makeAdapter(snapshots: () => VirtualAccountSnapshot[]): VirtualAccountAdapter {
  const real = createCliProxyVirtualAccountAdapter();
  return {
    id: "cliproxy",
    listAccounts: async () => snapshots(),
    nameAccounts: async () => ({ ok: true, results: [] }),
    prepareRequest: (...args) => real.prepareRequest(...args),
    fetchAccountUsage: (...args) => real.fetchAccountUsage(...args),
    classifyError: (...args) => real.classifyError(...args),
    connectionHealth: () => ({ healthy: true }),
    onDisconnect: async () => {},
  };
}

describe("adapter-sync removed virtual slot identity guard", () => {
  let tmpDir: string;
  let agentDir: string;
  let routingDbPath: string;
  let providersDbPath: string;
  let prevSingleStore: string | undefined;
  let prevStateDir: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "removed-slot-test-"));
    agentDir = path.join(tmpDir, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    routingDbPath = path.join(tmpDir, "routing.db");
    providersDbPath = path.join(tmpDir, "providers.db");

    prevSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "1";
    process.env.PLAYER_ONE_STATE_DIR = tmpDir;
    recheckAuthSingleStoreEnabled();

    setRoutingDbPathForTests(routingDbPath);
    setProvidersDbPathForTests(providersDbPath);
    clearRuntimeAuthProfileStoreSnapshots();
    clearVirtualAccountAdaptersForTests();
    flushRouterCaches();
  });

  afterEach(() => {
    clearVirtualAccountAdaptersForTests();
    clearRuntimeAuthProfileStoreSnapshots();
    flushRouterCaches();
    closeRoutingStore();
    closeProvidersStore();
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    if (prevSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = prevSingleStore;
    }
    if (prevStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
    }
    recheckAuthSingleStoreEnabled();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("allocates a fresh Arc slot for a different router naming its account a1, keeps old chat/rule/default/harness stopped, routes new picks over wire prefix a1, and holds across restart", async () => {
    const adapter = makeAdapter(() => [makeSnapshot({ ref: "orig-ref-1", prefix: "a1" })]);
    registerVirtualAccountAdapter(adapter);

    upsertProvider(
      { id: "cliproxy", type: "cliproxy", baseUrl: "http://127.0.0.1:8317/v1", enabled: true, discovery: false },
      "operator",
    );
    upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");

    saveAuthProfileStore(
      {
        version: 1,
        profiles: {
          "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF },
        },
        accountPlace: { "cliproxy:default": "routable" },
      },
      agentDir,
    );

    const origConn: AdapterConnectionContext = {
      connectionProfileId: "cliproxy:default",
      providerId: "cliproxy",
      baseUrl: "http://127.0.0.1:8317/v1",
    };
    await syncAdapterAccounts({ provider: "cliproxy", agentDir, adapter, conn: origConn, now: () => NOW });
    expect(
      ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }).profiles["anthropic:via:cliproxy:a1"],
    ).toBeDefined();

    // Disconnect the original router: deletes profiles and records hashed identity without raw URL or ref.
    await deleteAuthProfilesForProvider({ provider: "cliproxy", agentDir });
    const removedAfterDisconnect = readRemovedAccounts().get("anthropic:via:cliproxy:a1");
    expect(removedAfterDisconnect?.identityHash).toMatch(/^[a-f0-9]{64}$/u);
    const rawSetting = openRoutingStoreHandle()
      ?.stmt(`SELECT value_json FROM routing_settings WHERE key = ?`)
      .get(REMOVED_ACCOUNT_IDENTITIES_KEY) as { value_json?: string } | undefined;
    expect(rawSetting?.value_json).toBeDefined();
    expect(rawSetting?.value_json).not.toContain("8317");
    expect(rawSetting?.value_json).not.toContain("orig-ref-1");

    // Seed old rule, default chain, and unbound harness list referencing the removed a1 slot.
    writeRoutingTable({
      rules: [
        {
          id: "rule-old-a1",
          when: [{ provider: "channel", value: "telegram" }],
          use: { models: ["anthropic/claude-sonnet-5-5@anthropic:via:cliproxy:a1"] },
        },
      ],
      default: { models: ["anthropic/claude-sonnet-5-5@anthropic:via:cliproxy:a1"] },
    });
    writeHarnessPoolValue("codex", {
      accounts: [{ profileId: "anthropic:via:cliproxy:a1" }],
      out: [],
    });

    // Connect a DIFFERENT router (port 9999) whose account is also pre-named a1.
    const otherAdapter = makeAdapter(() => [makeSnapshot({ ref: "other-ref-1", prefix: "a1" })]);
    registerVirtualAccountAdapter(otherAdapter);
    upsertProvider(
      { id: "cliproxy", type: "cliproxy", baseUrl: "http://127.0.0.1:9999/v1", enabled: true, discovery: false },
      "operator",
    );
    saveAuthProfileStore(
      {
        version: 1,
        profiles: {
          "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF },
        },
        accountPlace: { "cliproxy:default": "routable" },
      },
      agentDir,
    );
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: "Default Pool",
      isDefault: true,
      accountOrder: [],
      strategy: { kind: "inherit" },
    });

    const otherConn: AdapterConnectionContext = {
      connectionProfileId: "cliproxy:default",
      providerId: "cliproxy",
      baseUrl: "http://127.0.0.1:9999/v1",
    };
    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: otherAdapter,
      conn: otherConn,
      now: () => NOW + 1_000,
    });
    flushRouterCaches();

    const storeAfterOther = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
    // Old a1 slot stays absent and removed; new router's account lands in fresh slot a2 with wire prefix a1.
    expect(storeAfterOther.profiles["anthropic:via:cliproxy:a1"]).toBeUndefined();
    const freshCred = storeAfterOther.profiles["anthropic:via:cliproxy:a2"];
    expect(freshCred).toBeDefined();
    expect(freshCred?.type === "api_key" && freshCred.via?.prefix).toBe("a1");
    expect(freshCred?.type === "api_key" && freshCred.via?.ref).toBe("other-ref-1");

    // 1. Old chat pinned to a1 stays stopped.
    expect(
      removedDirectSessionPin({ modelOverride: "claude-sonnet-5-5@anthropic:via:cliproxy:a1" }, (id) =>
        Boolean(storeAfterOther.profiles[id]),
      )?.profileId,
    ).toBe("anthropic:via:cliproxy:a1");

    // 2. Old rule naming a1 stays stopped.
    const cfg = { agents: { defaults: { workspace: tmpDir } } } as PlayerOneConfig;
    const ruleRoute = resolveRoute({ cfg, context: { messageChannel: "telegram" } });
    expect(ruleRoute.source).toBe("none");
    expect(ruleRoute.source === "none" && ruleRoute.removedAccountRefused).toBe(true);

    // 3. Old default chain naming a1 stays stopped.
    const defaultRoute = resolveRoute({ cfg, context: {} });
    expect(defaultRoute.source).toBe("none");
    expect(defaultRoute.source === "none" && defaultRoute.removedAccountRefused).toBe(true);

    // 4. Unbound harness list naming a1 still counts as customised and fails closed (never Default).
    expect(
      isLegacyHarnessListCustomized({
        harness: "codex",
        record: readHarnessPoolRecord("codex"),
        store: storeAfterOther,
      }),
    ).toBe(true);
    expect(resolveEffectiveHarnessPool({ harness: "codex", store: storeAfterOther }).source).toBe("legacy");
    expect(readEffectiveHarnessListedAccounts({ harness: "codex", store: storeAfterOther })).toEqual([]);
    const bound = resolveHarnessBoundPool({ harness: "codex", store: storeAfterOther, migrate: false });
    expect(bound.poolId).toBe(REMOVED_ACCOUNT_HARNESS_POOL_ID);
    expect(bound.pool.accountOrder).toEqual([]);

    // 5. New picks of the fresh slot a2 work, and wire calls still use prefix a1.
    expect(
      removedDirectSessionPin({ modelOverride: "claude-sonnet-5-5@anthropic:via:cliproxy:a2" }, (id) =>
        Boolean(storeAfterOther.profiles[id]),
      ),
    ).toBeUndefined();
    const transport = resolveOutboundTransport(
      storeAfterOther,
      "anthropic:via:cliproxy:a2",
      "anthropic/claude-sonnet-5-5",
      "chat",
      { clientToken: "client-token" }, // secret-scan-ok: test fixture
    );
    expect(transport.ok).toBe(true);
    expect(transport.ok && transport.mode === "virtual" && transport.via.prefix).toBe("a1");
    expect(transport.ok && transport.mode === "virtual" && transport.wireModelId).toBe("a1/claude-sonnet-5-5");

    // 6. Restart in between: close stores, clear caches, re-open, sync again -> slot a2 stays stable and a1 stays stopped.
    closeRoutingStore();
    closeProvidersStore();
    clearRuntimeAuthProfileStoreSnapshots();
    flushRouterCaches();
    setRoutingDbPathForTests(routingDbPath);
    setProvidersDbPathForTests(providersDbPath);

    const resyncAfterRestart = await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: otherAdapter,
      conn: otherConn,
      now: () => NOW + 2_000,
    });
    expect(resyncAfterRestart?.changed).toBe(false);
    const storeAfterRestart = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
    expect(storeAfterRestart.profiles["anthropic:via:cliproxy:a1"]).toBeUndefined();
    expect(storeAfterRestart.profiles["anthropic:via:cliproxy:a2"]).toBeDefined();
    expect(
      removedDirectSessionPin({ modelOverride: "claude-sonnet-5-5@anthropic:via:cliproxy:a1" }, (id) =>
        Boolean(storeAfterRestart.profiles[id]),
      )?.profileId,
    ).toBe("anthropic:via:cliproxy:a1");
  });

  it("allows the same account on the same router to return to a1 across a restart, clearing its removal record", async () => {
    const adapter = makeAdapter(() => [makeSnapshot({ ref: "orig-ref-1", prefix: "a1" })]);
    registerVirtualAccountAdapter(adapter);
    upsertProvider(
      { id: "cliproxy", type: "cliproxy", baseUrl: "http://127.0.0.1:8317/v1", enabled: true, discovery: false },
      "operator",
    );
    saveAuthProfileStore(
      {
        version: 1,
        profiles: {
          "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF },
        },
        accountPlace: { "cliproxy:default": "routable" },
      },
      agentDir,
    );
    const conn: AdapterConnectionContext = {
      connectionProfileId: "cliproxy:default",
      providerId: "cliproxy",
      baseUrl: "http://127.0.0.1:8317/v1",
    };

    await syncAdapterAccounts({ provider: "cliproxy", agentDir, adapter, conn, now: () => NOW });
    await deleteAuthProfilesForProvider({ provider: "cliproxy", agentDir });
    expect(readRemovedAccounts().get("anthropic:via:cliproxy:a1")?.identityHash).toMatch(/^[a-f0-9]{64}$/u);

    // Restart before reconnecting the same router.
    closeRoutingStore();
    closeProvidersStore();
    clearRuntimeAuthProfileStoreSnapshots();
    flushRouterCaches();
    setRoutingDbPathForTests(routingDbPath);
    setProvidersDbPathForTests(providersDbPath);

    upsertProvider(
      { id: "cliproxy", type: "cliproxy", baseUrl: "http://127.0.0.1:8317/v1", enabled: true, discovery: false },
      "operator",
    );
    saveAuthProfileStore(
      {
        version: 1,
        profiles: {
          "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF },
        },
        accountPlace: { "cliproxy:default": "routable" },
      },
      agentDir,
    );
    await syncAdapterAccounts({ provider: "cliproxy", agentDir, adapter, conn, now: () => NOW + 1_000 });

    const store = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
    expect(store.profiles["anthropic:via:cliproxy:a1"]).toBeDefined();
    expect(store.profiles["anthropic:via:cliproxy:a2"]).toBeUndefined();
    expect(readRemovedAccounts().get("anthropic:via:cliproxy:a1")).toBeUndefined();
    expect(
      removedDirectSessionPin({ modelOverride: "claude-sonnet-5-5@anthropic:via:cliproxy:a1" }, (id) =>
        Boolean(store.profiles[id]),
      ),
    ).toBeUndefined();
  });

  it("reads an account as deleted in its router only from a second good list ten minutes on, and takes it back when it returns", async () => {
    const account = "anthropic:via:cliproxy:a1";
    let listed: VirtualAccountSnapshot[] | Error = [makeSnapshot({ ref: "orig-ref-1", prefix: "a1" })];
    const adapter: VirtualAccountAdapter = {
      ...makeAdapter(() => []),
      listAccounts: async (conn) => {
        if (listed instanceof Error) {
          throw listed;
        }
        conn.onListing?.({ refs: listed.map((snapshot) => snapshot.ref), complete: true });
        return listed;
      },
    };
    registerVirtualAccountAdapter(adapter);
    upsertProvider(
      { id: "cliproxy", type: "cliproxy", baseUrl: "http://127.0.0.1:8317/v1", enabled: true, discovery: false },
      "operator",
    );
    saveAuthProfileStore(
      {
        version: 1,
        profiles: { "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF } },
        accountPlace: { "cliproxy:default": "routable" },
      },
      agentDir,
    );
    const conn: AdapterConnectionContext = {
      connectionProfileId: "cliproxy:default",
      providerId: "cliproxy",
      baseUrl: "http://127.0.0.1:8317/v1",
    };
    const sync = (at: number) => syncAdapterAccounts({ provider: "cliproxy", agentDir, adapter, conn, now: () => at });
    const stored = () => ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }).profiles[account];

    await sync(NOW);
    expect(stored()).toBeDefined();

    listed = [];
    await sync(NOW + 1_000);
    expect(stored()).toBeUndefined();
    expect(readRemovedAccounts().has(account)).toBe(false);

    listed = new Error("unreachable");
    await sync(NOW + 1_000 + ROUTER_DROP_CONFIRM_MS);
    expect(readRemovedAccounts().has(account)).toBe(false);

    listed = [];
    await sync(NOW + 2_000 + ROUTER_DROP_CONFIRM_MS);
    expect(readRemovedAccounts().get(account)).toMatchObject({ cause: "router-dropped" });

    listed = [makeSnapshot({ ref: "orig-ref-1", prefix: "a1" })];
    await sync(NOW + 3_000 + ROUTER_DROP_CONFIRM_MS);
    expect(stored()).toBeDefined();
    expect(readRemovedAccounts().has(account)).toBe(false);
  });

  /** A connected router whose list the test sets, with one account synced and then missing from a complete list. */
  async function syncedRouter() {
    const account = "anthropic:via:cliproxy:a1";
    let snapshots = [makeSnapshot({ ref: "orig-ref-1", prefix: "a1" })];
    let listing: AdapterAccountListing | undefined = { refs: ["orig-ref-1"], complete: true };
    const adapter: VirtualAccountAdapter = {
      ...makeAdapter(() => []),
      listAccounts: async (conn) => {
        if (listing) {
          conn.onListing?.(listing);
        }
        return snapshots;
      },
    };
    registerVirtualAccountAdapter(adapter);
    upsertProvider(
      { id: "cliproxy", type: "cliproxy", baseUrl: "http://127.0.0.1:8317/v1", enabled: true, discovery: false },
      "operator",
    );
    saveAuthProfileStore(
      {
        version: 1,
        profiles: { "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF } },
        accountPlace: { "cliproxy:default": "routable" },
      },
      agentDir,
    );
    const conn: AdapterConnectionContext = {
      connectionProfileId: "cliproxy:default",
      providerId: "cliproxy",
      baseUrl: "http://127.0.0.1:8317/v1",
    };
    const sync = (at: number, next?: { snapshots: VirtualAccountSnapshot[]; listing?: AdapterAccountListing }) => {
      if (next) {
        snapshots = next.snapshots;
        listing = next.listing;
      }
      return syncAdapterAccounts({ provider: "cliproxy", agentDir, adapter, conn, now: () => at });
    };
    await sync(NOW);
    expect(
      ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }).profiles[account],
      "the account is synced",
    ).toBeDefined();
    return { account, sync };
  }

  it.each([
    { what: "listed without a usable name", listing: { refs: ["orig-ref-1"], complete: true } },
    { what: "missing from a list that was cut short", listing: { refs: ["other-ref"], complete: false } },
    { what: "missing from a list its adapter says nothing about", listing: undefined },
  ])("doesn't count an account as missing when it is $what", async ({ listing }) => {
    const { account, sync } = await syncedRouter();
    await sync(NOW + 1_000, { snapshots: [], listing });
    expect(
      ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }).profiles[account],
      "the sync drops it all the same",
    ).toBeUndefined();
    expect(readPendingRouterDrops().size).toBe(0);
    await sync(NOW + 1_000 + ROUTER_DROP_CONFIRM_MS);
    expect(readRemovedAccounts().has(account)).toBe(false);
  });

  it.each([
    {
      how: "disconnected",
      remove: () => deleteAuthProfilesForProvider({ provider: "cliproxy", agentDir }),
    },
    {
      how: "removed as an account",
      remove: () => deleteAuthProfile({ profileId: "cliproxy:default", agentDir }),
    },
  ])(
    "counts a missing account as deleted in its router when the router is $how during the wait",
    async ({ remove }) => {
      const { account, sync } = await syncedRouter();
      await sync(NOW + 1_000, { snapshots: [], listing: { refs: [], complete: true } });
      expect(readPendingRouterDrops().has(account)).toBe(true);
      await remove();
      expect(readPendingRouterDrops().size).toBe(0);
      expect(readRemovedAccounts().get(account)).toMatchObject({ cause: "router-dropped" });
      expect(readRemovedAccounts().get(account)?.identityHash).toMatch(/^[a-f0-9]{64}$/u);
    },
  );

  it("fails closed into a fresh slot when a removal row has no recorded identity", async () => {
    const adapter = makeAdapter(() => [makeSnapshot({ ref: "orig-ref-1", prefix: "a1" })]);
    registerVirtualAccountAdapter(adapter);
    upsertProvider(
      { id: "cliproxy", type: "cliproxy", baseUrl: "http://127.0.0.1:8317/v1", enabled: true, discovery: false },
      "operator",
    );
    saveAuthProfileStore(
      {
        version: 1,
        profiles: {
          "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF },
        },
        accountPlace: { "cliproxy:default": "routable" },
      },
      agentDir,
    );

    // Removal recorded without an identity hash (e.g. from a table written before identity tracking).
    recordRemovedAccounts(["anthropic:via:cliproxy:a1"], "provider-disconnect", NOW - 10_000);
    expect(readRemovedAccounts().get("anthropic:via:cliproxy:a1")?.identityHash).toBeUndefined();

    const conn: AdapterConnectionContext = {
      connectionProfileId: "cliproxy:default",
      providerId: "cliproxy",
      baseUrl: "http://127.0.0.1:8317/v1",
    };
    await syncAdapterAccounts({ provider: "cliproxy", agentDir, adapter, conn, now: () => NOW });

    const store = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
    expect(store.profiles["anthropic:via:cliproxy:a1"]).toBeUndefined();
    const freshCred = store.profiles["anthropic:via:cliproxy:a2"];
    expect(freshCred).toBeDefined();
    expect(freshCred?.type === "api_key" && freshCred.via?.prefix).toBe("a1");
    expect(
      removedDirectSessionPin({ modelOverride: "claude-sonnet-5-5@anthropic:via:cliproxy:a1" }, (id) =>
        Boolean(store.profiles[id]),
      )?.profileId,
    ).toBe("anthropic:via:cliproxy:a1");
  });

  it("keeps live a1 and clears its stale no-hash removal row on first sync after upgrade from a removal-only build", async () => {
    const adapter = makeAdapter(() => [makeSnapshot({ ref: "orig-ref-1", prefix: "a1" })]);
    registerVirtualAccountAdapter(adapter);
    upsertProvider(
      { id: "cliproxy", type: "cliproxy", baseUrl: "http://127.0.0.1:8317/v1", enabled: true, discovery: false },
      "operator",
    );
    upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");

    // Seed the exact pre-upgrade state directly on disk without going through saveAuthProfileStore
    // (which would clear removed_accounts): live a1 in auth-profiles.json, stale provider-disconnect
    // row in removed_accounts, and no removedAccountIdentities entry in routing_settings.
    const authStorePath = resolveAuthStorePath(agentDir);
    fs.mkdirSync(path.dirname(authStorePath), { recursive: true });
    fs.writeFileSync(
      authStorePath,
      JSON.stringify(
        {
          version: 1,
          profiles: {
            "cliproxy:default": {
              type: "api_key",
              provider: "cliproxy",
              keyRef: KEY_REF,
              metadata: { routerUnpinnedDefaultOff: "1" },
            },
            "anthropic:via:cliproxy:a1": {
              type: "api_key",
              provider: "anthropic",
              keyRef: KEY_REF,
              accountKind: "subscription",
              servedModels: ["claude-sonnet-5-5"],
              servedKinds: ["chat"],
              display: { status: "active" },
              via: {
                adapter: "cliproxy",
                connectionProfileId: "cliproxy:default",
                prefix: "a1",
                ref: "orig-ref-1",
                label: "CLIProxyAPI",
              },
            },
          },
          accountPlace: {
            "cliproxy:default": "not_routable",
            "anthropic:via:cliproxy:a1": "routable",
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    clearRuntimeAuthProfileStoreSnapshots();

    recordRemovedAccounts(["anthropic:via:cliproxy:a1"], "provider-disconnect", NOW - 10_000);
    expect(readRemovedAccounts().get("anthropic:via:cliproxy:a1")?.cause).toBe("provider-disconnect");
    expect(readRemovedAccounts().get("anthropic:via:cliproxy:a1")?.identityHash).toBeUndefined();
    const identitiesBefore = openRoutingStoreHandle()
      ?.stmt(`SELECT value_json FROM routing_settings WHERE key = ?`)
      .get(REMOVED_ACCOUNT_IDENTITIES_KEY) as { value_json?: string } | undefined;
    expect(identitiesBefore).toBeUndefined();

    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["anthropic:via:cliproxy:a1"],
      strategy: { kind: "inherit" },
    });
    writeRoutingTable({
      rules: [
        {
          id: "rule-live-a1",
          when: [{ provider: "channel", value: "telegram" }],
          use: { models: ["anthropic/claude-sonnet-5-5@anthropic:via:cliproxy:a1"] },
        },
      ],
      default: { models: ["anthropic/claude-sonnet-5-5@anthropic:via:cliproxy:a1"] },
    });
    flushRouterCaches();

    const conn: AdapterConnectionContext = {
      connectionProfileId: "cliproxy:default",
      providerId: "cliproxy",
      baseUrl: "http://127.0.0.1:8317/v1",
    };

    // 1. First sync on this build: a1 stays in place, nothing is renamed/added, stale removal row is cleared.
    const firstSync = await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter,
      conn,
      now: () => NOW,
    });
    expect(firstSync?.changed).toBe(false);
    expect(firstSync?.added).toEqual([]);
    expect(firstSync?.renamedProfiles).toEqual({});
    expect(readRemovedAccounts().get("anthropic:via:cliproxy:a1")).toBeUndefined();

    const storeAfterFirst = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
    expect(storeAfterFirst.profiles["anthropic:via:cliproxy:a1"]).toBeDefined();
    expect(storeAfterFirst.profiles["anthropic:via:cliproxy:a2"]).toBeUndefined();

    // Chat, rule, and default chain all keep using a1.
    expect(
      removedDirectSessionPin({ modelOverride: "claude-sonnet-5-5@anthropic:via:cliproxy:a1" }, (id) =>
        Boolean(storeAfterFirst.profiles[id]),
      ),
    ).toBeUndefined();
    const cfg = { agents: { defaults: { workspace: tmpDir } } } as PlayerOneConfig;
    const ruleRoute = resolveRoute({ cfg, context: { messageChannel: "telegram" } });
    expect(ruleRoute.source).toBe("rule");
    expect(ruleRoute.primary?.provider).toBe("anthropic");
    expect(ruleRoute.primaryProfileId).toBe("anthropic:via:cliproxy:a1");
    const defaultRoute = resolveRoute({ cfg, context: {} });
    expect(defaultRoute.source).toBe("default");
    expect(defaultRoute.primary?.provider).toBe("anthropic");
    expect(defaultRoute.primaryProfileId).toBe("anthropic:via:cliproxy:a1");

    // 2. Restart and run a second sync: same result.
    closeRoutingStore();
    closeProvidersStore();
    clearRuntimeAuthProfileStoreSnapshots();
    flushRouterCaches();
    setRoutingDbPathForTests(routingDbPath);
    setProvidersDbPathForTests(providersDbPath);

    const secondSync = await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter,
      conn,
      now: () => NOW + 1_000,
    });
    expect(secondSync?.changed).toBe(false);
    expect(readRemovedAccounts().get("anthropic:via:cliproxy:a1")).toBeUndefined();
    expect(
      ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }).profiles["anthropic:via:cliproxy:a1"],
    ).toBeDefined();

    // 3. Because the stale row was cleared, a later unrecorded drop leaves a1 without a removal record.
    expect(
      removedDirectSessionPin({ modelOverride: "claude-sonnet-5-5@anthropic:via:cliproxy:a1" }, () => false),
    ).toBeUndefined();
  });

  it("reclaims a fresh-allocated slot (a2) when its router disconnects and reconnects", async () => {
    const adapterA = makeAdapter(() => [makeSnapshot({ ref: "router-a-ref", prefix: "a1" })]);
    registerVirtualAccountAdapter(adapterA);
    upsertProvider(
      { id: "cliproxy", type: "cliproxy", baseUrl: "http://127.0.0.1:8317/v1", enabled: true, discovery: false },
      "operator",
    );
    saveAuthProfileStore(
      {
        version: 1,
        profiles: { "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF } },
        accountPlace: { "cliproxy:default": "routable" },
      },
      agentDir,
    );
    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: adapterA,
      conn: { connectionProfileId: "cliproxy:default", providerId: "cliproxy", baseUrl: "http://127.0.0.1:8317/v1" },
      now: () => NOW,
    });
    // Disconnect Router A -> a1 recorded with Router A's hash.
    await deleteAuthProfilesForProvider({ provider: "cliproxy", agentDir });

    // Connect Router B (port 9999) whose account is also named a1 -> gets fresh slot a2.
    const adapterB = makeAdapter(() => [makeSnapshot({ ref: "router-b-ref", prefix: "a1" })]);
    registerVirtualAccountAdapter(adapterB);
    upsertProvider(
      { id: "cliproxy", type: "cliproxy", baseUrl: "http://127.0.0.1:9999/v1", enabled: true, discovery: false },
      "operator",
    );
    saveAuthProfileStore(
      {
        version: 1,
        profiles: { "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF } },
        accountPlace: { "cliproxy:default": "routable" },
      },
      agentDir,
    );
    const connB: AdapterConnectionContext = {
      connectionProfileId: "cliproxy:default",
      providerId: "cliproxy",
      baseUrl: "http://127.0.0.1:9999/v1",
    };
    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: adapterB,
      conn: connB,
      now: () => NOW + 1_000,
    });
    expect(
      ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }).profiles["anthropic:via:cliproxy:a2"],
    ).toBeDefined();

    // Disconnect Router B -> a2 recorded with Router B's hash.
    await deleteAuthProfilesForProvider({ provider: "cliproxy", agentDir });
    expect(readRemovedAccounts().get("anthropic:via:cliproxy:a2")?.identityHash).toMatch(/^[a-f0-9]{64}$/u);

    // Reconnect Router B -> reclaims a2 (not a3, not a1) and clears a2's removal record.
    saveAuthProfileStore(
      {
        version: 1,
        profiles: { "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF } },
        accountPlace: { "cliproxy:default": "routable" },
      },
      agentDir,
    );
    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: adapterB,
      conn: connB,
      now: () => NOW + 2_000,
    });

    const storeAfterReturn = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
    expect(storeAfterReturn.profiles["anthropic:via:cliproxy:a2"]).toBeDefined();
    expect(storeAfterReturn.profiles["anthropic:via:cliproxy:a3"]).toBeUndefined();
    expect(storeAfterReturn.profiles["anthropic:via:cliproxy:a1"]).toBeUndefined();
    expect(readRemovedAccounts().get("anthropic:via:cliproxy:a2")).toBeUndefined();
    expect(readRemovedAccounts().get("anthropic:via:cliproxy:a1")).toBeDefined();
  });

  it("never fills unrecorded gaps in fresh slots or naming even after the router row is deleted", async () => {
    let routerASnaps = [makeSnapshot({ ref: "a-ref-1", prefix: "a1" }), makeSnapshot({ ref: "a-ref-2", prefix: "a2" })];
    const adapterA = makeAdapter(() => routerASnaps);
    registerVirtualAccountAdapter(adapterA);
    upsertProvider(
      { id: "cliproxy", type: "cliproxy", baseUrl: "http://127.0.0.1:8317/v1", enabled: true, discovery: false },
      "operator",
    );
    saveAuthProfileStore(
      {
        version: 1,
        profiles: { "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF } },
        accountPlace: { "cliproxy:default": "routable" },
      },
      agentDir,
    );
    const connA: AdapterConnectionContext = {
      connectionProfileId: "cliproxy:default",
      providerId: "cliproxy",
      baseUrl: "http://127.0.0.1:8317/v1",
    };
    await syncAdapterAccounts({ provider: "cliproxy", agentDir, adapter: adapterA, conn: connA, now: () => NOW });
    expect(readAdapterAccountHighWater("cliproxy")).toBe(2);

    // Router A drops a2 without creating a removal record, leaving an unrecorded gap at a2.
    routerASnaps = [makeSnapshot({ ref: "a-ref-1", prefix: "a1" })];
    await syncAdapterAccounts({ provider: "cliproxy", agentDir, adapter: adapterA, conn: connA, now: () => NOW + 500 });
    expect(readRemovedAccounts().get("anthropic:via:cliproxy:a2")).toBeUndefined();

    // Disconnect and delete Router A's provider row (removing nextAccountNumber as well).
    await deleteAuthProfilesForProvider({ provider: "cliproxy", agentDir });
    deleteProvider("cliproxy");

    // High-water mark in routing_settings survives provider deletion.
    const highWaterSetting = openRoutingStoreHandle()
      ?.stmt(`SELECT value_json FROM routing_settings WHERE key = ?`)
      .get(ADAPTER_ACCOUNT_HIGH_WATER_KEY) as { value_json?: string } | undefined;
    expect(highWaterSetting?.value_json).toContain('"cliproxy":2');

    // Connect Router B naming its account a1 -> must allocate a3, skipping the unrecorded a2 gap.
    const adapterB = makeAdapter(() => [makeSnapshot({ ref: "b-ref-1", prefix: "a1" })]);
    registerVirtualAccountAdapter(adapterB);
    upsertProvider(
      { id: "cliproxy", type: "cliproxy", baseUrl: "http://127.0.0.1:9999/v1", enabled: true, discovery: false },
      "operator",
    );
    saveAuthProfileStore(
      {
        version: 1,
        profiles: { "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF } },
        accountPlace: { "cliproxy:default": "routable" },
      },
      agentDir,
    );
    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: adapterB,
      conn: { connectionProfileId: "cliproxy:default", providerId: "cliproxy", baseUrl: "http://127.0.0.1:9999/v1" },
      now: () => NOW + 1_000,
    });

    const storeAfterB = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
    expect(storeAfterB.profiles["anthropic:via:cliproxy:a1"]).toBeUndefined();
    expect(storeAfterB.profiles["anthropic:via:cliproxy:a2"]).toBeUndefined();
    expect(storeAfterB.profiles["anthropic:via:cliproxy:a3"]).toBeDefined();
    expect(readAdapterAccountHighWater("cliproxy")).toBe(3);

    // planAdapterAccountNames also respects the high-water mark and never fills the a2 gap.
    const plan = planAdapterAccountNames({
      provider: "cliproxy",
      adapterId: "cliproxy",
      snapshots: [
        makeSnapshot({ ref: "b-ref-1", prefix: "a1" }),
        { ...makeSnapshot({ ref: "b-ref-unnamed", prefix: "" }), prefix: undefined },
      ],
      nextNumber: 1,
    });
    expect(plan.preferredPrefixes).toEqual({ "b-ref-unnamed": "a4" });
  });

  it("warns in the in-place router replace confirmation that chats may run on a different account", () => {
    const message = formatRouterReplaceConfirmMessage({
      provider: "cliproxy",
      existingProfileId: "cliproxy:default",
      existingBaseUrl: "http://127.0.0.1:8317",
      keyLabel: "Arc-managed key",
      isMintedKey: true,
      managementKeyLinked: true,
      syncedAccountCount: 2,
      poolNames: ["Default Pool"],
      sameRouter: false,
      fingerprint: "fp-1234",
    });
    expect(message).toContain(
      "Chats set to this router's accounts will run on the new router's accounts with the same names, so a different account may pay.",
    );
  });

  it("clears a stale pre-upgrade removal row even if the first sync drops the live account, so it returns to a1", async () => {
    let snapshots: VirtualAccountSnapshot[] = [];
    const adapter = makeAdapter(() => snapshots);
    registerVirtualAccountAdapter(adapter);
    upsertProvider(
      { id: "cliproxy", type: "cliproxy", baseUrl: "http://127.0.0.1:8317/v1", enabled: true, discovery: false },
      "operator",
    );

    const authStorePath = resolveAuthStorePath(agentDir);
    fs.mkdirSync(path.dirname(authStorePath), { recursive: true });
    fs.writeFileSync(
      authStorePath,
      JSON.stringify(
        {
          version: 1,
          profiles: {
            "cliproxy:default": {
              type: "api_key",
              provider: "cliproxy",
              keyRef: KEY_REF,
              metadata: { routerUnpinnedDefaultOff: "1" },
            },
            "anthropic:via:cliproxy:a1": {
              type: "api_key",
              provider: "anthropic",
              keyRef: KEY_REF,
              accountKind: "subscription",
              servedModels: ["claude-sonnet-5-5"],
              servedKinds: ["chat"],
              display: { status: "active" },
              via: {
                adapter: "cliproxy",
                connectionProfileId: "cliproxy:default",
                prefix: "a1",
                ref: "orig-ref-1",
                label: "CLIProxyAPI",
              },
            },
          },
          accountPlace: {
            "cliproxy:default": "not_routable",
            "anthropic:via:cliproxy:a1": "routable",
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    clearRuntimeAuthProfileStoreSnapshots();
    recordRemovedAccounts(["anthropic:via:cliproxy:a1"], "provider-disconnect", NOW - 10_000);
    expect(readRemovedAccounts().get("anthropic:via:cliproxy:a1")).toBeDefined();

    const conn: AdapterConnectionContext = {
      connectionProfileId: "cliproxy:default",
      providerId: "cliproxy",
      baseUrl: "http://127.0.0.1:8317/v1",
    };
    // First sync drops a1 from the router's list: because a1 was live before this sync, the stale row must be cleared.
    await syncAdapterAccounts({ provider: "cliproxy", agentDir, adapter, conn, now: () => NOW });
    expect(
      ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }).profiles["anthropic:via:cliproxy:a1"],
    ).toBeUndefined();
    expect(readRemovedAccounts().get("anthropic:via:cliproxy:a1")).toBeUndefined();

    // Next sync lists a1 again: it returns to its original a1 slot rather than a fresh number.
    snapshots = [makeSnapshot({ ref: "orig-ref-1", prefix: "a1" })];
    await syncAdapterAccounts({ provider: "cliproxy", agentDir, adapter, conn, now: () => NOW + 1_000 });
    const storeAfterReturn = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
    expect(storeAfterReturn.profiles["anthropic:via:cliproxy:a1"]).toBeDefined();
    expect(storeAfterReturn.profiles["anthropic:via:cliproxy:a2"]).toBeUndefined();
  });

  it("adds no new accounts and keeps existing remapped slots in place while routing.db cannot be opened", async () => {
    const adapterA = makeAdapter(() => [makeSnapshot({ ref: "a-ref", prefix: "a1" })]);
    registerVirtualAccountAdapter(adapterA);
    upsertProvider(
      { id: "cliproxy", type: "cliproxy", baseUrl: "http://127.0.0.1:8317/v1", enabled: true, discovery: false },
      "operator",
    );
    saveAuthProfileStore(
      {
        version: 1,
        profiles: { "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF } },
        accountPlace: { "cliproxy:default": "routable" },
      },
      agentDir,
    );
    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: adapterA,
      conn: { connectionProfileId: "cliproxy:default", providerId: "cliproxy", baseUrl: "http://127.0.0.1:8317/v1" },
      now: () => NOW,
    });
    await deleteAuthProfilesForProvider({ provider: "cliproxy", agentDir });

    // Router B gets remapped slot a2 for its wire prefix a1.
    let snapsB = [makeSnapshot({ ref: "b-ref-1", prefix: "a1" })];
    const adapterB = makeAdapter(() => snapsB);
    registerVirtualAccountAdapter(adapterB);
    upsertProvider(
      { id: "cliproxy", type: "cliproxy", baseUrl: "http://127.0.0.1:9999/v1", enabled: true, discovery: false },
      "operator",
    );
    saveAuthProfileStore(
      {
        version: 1,
        profiles: { "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF } },
        accountPlace: { "cliproxy:default": "routable" },
      },
      agentDir,
    );
    const connB: AdapterConnectionContext = {
      connectionProfileId: "cliproxy:default",
      providerId: "cliproxy",
      baseUrl: "http://127.0.0.1:9999/v1",
    };
    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: adapterB,
      conn: connB,
      now: () => NOW + 1_000,
    });
    expect(
      ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }).profiles["anthropic:via:cliproxy:a2"],
    ).toBeDefined();

    // Make routing.db unopenable by pointing it beneath a regular file.
    const blockerFile = path.join(tmpDir, "not-a-directory");
    fs.writeFileSync(blockerFile, "blocker", "utf8");
    setRoutingDbPathForTests(path.join(blockerFile, "routing.db"));

    // Sync with existing b-ref-1 (wire a1, stored at a2) plus a brand-new account b-ref-2 (wire a3).
    snapsB = [makeSnapshot({ ref: "b-ref-1", prefix: "a1" }), makeSnapshot({ ref: "b-ref-2", prefix: "a3" })];
    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: adapterB,
      conn: connB,
      now: () => NOW + 2_000,
    });

    const storeWhileClosed = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
    expect(storeWhileClosed.profiles["anthropic:via:cliproxy:a2"]).toBeDefined();
    expect(storeWhileClosed.profiles["anthropic:via:cliproxy:a1"]).toBeUndefined();
    expect(storeWhileClosed.profiles["anthropic:via:cliproxy:a3"]).toBeUndefined();
  });

  it("aborts an in-flight sync when the router address changes while listAccounts is running", async () => {
    upsertProvider(
      { id: "cliproxy", type: "cliproxy", baseUrl: "http://127.0.0.1:8317/v1", enabled: true, discovery: false },
      "operator",
    );
    saveAuthProfileStore(
      {
        version: 1,
        profiles: { "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF } },
        accountPlace: { "cliproxy:default": "routable" },
      },
      agentDir,
    );
    const racingAdapter = makeAdapter(() => {
      // Simulate the operator swapping the router to port 9999 while port 8317's list is in flight.
      upsertProvider(
        { id: "cliproxy", type: "cliproxy", baseUrl: "http://127.0.0.1:9999/v1", enabled: true, discovery: false },
        "operator",
      );
      return [makeSnapshot({ ref: "stale-8317-ref", prefix: "a1" })];
    });
    registerVirtualAccountAdapter(racingAdapter);

    const outcome = await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: racingAdapter,
      conn: { connectionProfileId: "cliproxy:default", providerId: "cliproxy", baseUrl: "http://127.0.0.1:8317/v1" },
      now: () => NOW,
    });

    expect(outcome).toBeUndefined();
    expect(
      ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }).profiles["anthropic:via:cliproxy:a1"],
    ).toBeUndefined();
  });
});
