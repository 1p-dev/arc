import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { allocateCliProxyOpaquePrefixes } from "../../../extensions/cliproxy/src/virtual-account-mapping.js";
import {
  listConnectedRouterIds,
  resetRouterBackgroundSyncForTests,
  runRouterBackgroundSync,
} from "../../gateway/router-panel/background-sync.js";
import { lastAccountProvider } from "../../gateway/server-methods/disconnect-references.js";
import type { ProviderRecord } from "../providers/store.js";
import { clearAdapterSnapshotsForTests } from "../providers/virtual-account-adapter.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
  type AdapterConnectionContext,
  type VirtualAccountAdapter,
  type VirtualAccountSnapshot,
} from "../providers/virtual-account-adapter.js";
import {
  clearVirtualAccountModelEffortsForTests,
  getVirtualAccountModelEfforts,
} from "../providers/virtual-account-models.js";
import { clearVirtualAccountMigrationMarkerForTests, lookupMigratedProfile } from "../routing/migration-redirects.js";
import {
  DEFAULT_ACCOUNT_POOL_ID,
  readAccountPool,
  readDefaultAccountPool,
  writeAccountPool,
} from "../routing/pools-store.js";
import { removedDirectSessionPin } from "../routing/removed-account-refusal.js";
import { recordRemovedAccounts, routerAccountIdentityHash } from "../routing/removed-accounts.js";
import {
  closeRoutingStore,
  openRoutingStoreHandle,
  readHarnessPoolValue,
  readModelSwitches,
  readRoutingTable,
  setModelSwitch,
  setRoutingDbPathForTests,
  writeHarnessPoolValue,
  writeRoutingTable,
} from "../routing/store.js";
import {
  autoNameAdapterAccountsAfterRead,
  nameAdapterAccounts,
  planAdapterAccountNames,
  resetAdapterAutoNamingForTests,
  resetAdapterNamingForTests,
} from "./adapter-naming.js";
import {
  applyAdapterAccountsToStore,
  notifyAdapterOnDisconnect,
  syncAdapterAccounts,
  virtualAccountProfilesOf,
} from "./adapter-sync.js";
import { handleOnboardAuthRemove, ROUTER_DERIVED_REMOVE_REFUSED } from "./auth-remove.js";
import {
  resetVirtualAccountMigrationForTests,
  type VirtualAccountMigrationResult,
} from "./migrate-virtual-accounts.js";
import { recheckAuthSingleStoreEnabled } from "./paths.js";
import { deleteAuthProfilesForProvider } from "./profiles.js";
import { readAccountPlace } from "./routability.js";
import { clearRuntimeAuthProfileStoreSnapshots, ensureAuthProfileStore, saveAuthProfileStore } from "./store.js";
import type { AuthProfileStore, VirtualAccountCredential } from "./types.js";

// A router sync never edits routing rules (Use in Arc, T-1206, plan 05; T-1209 item 4): the operator's removal does.
const routingCleanup = vi.hoisted(() => ({ calls: [] as string[][], providerCalls: [] as string[][] }));
vi.mock("../routing/removed-account-entries.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../routing/removed-account-entries.js")>();
  return {
    ...actual,
    cleanRoutingAfterAccountsRemoved: async (
      ids: readonly string[],
      deps?: Parameters<typeof actual.cleanRoutingAfterAccountsRemoved>[1],
    ) => {
      routingCleanup.calls.push([...ids]);
      return actual.cleanRoutingAfterAccountsRemoved(ids, deps);
    },
    cleanRoutingAfterProviderRemoved: async (
      ids: readonly string[],
      options?: Parameters<typeof actual.cleanRoutingAfterProviderRemoved>[1],
    ) => {
      routingCleanup.providerCalls.push([...ids]);
      return actual.cleanRoutingAfterProviderRemoved(ids, options);
    },
  };
});

const KEY_REF = { source: "vault" as const, provider: "player-one" as const, id: "item-cliproxy-client" };
const NOW = Date.parse("2026-12-04T02:00:00Z");
const NOW_ISO = "2026-12-04T02:00:00.000Z";

function makeAdapter(overrides: Partial<VirtualAccountAdapter> = {}): VirtualAccountAdapter {
  return {
    id: "cliproxy",
    listAccounts: async () => [],
    nameAccounts: async () => ({ ok: true, results: [] }),
    prepareRequest: () => null,
    fetchAccountUsage: async () => ({ provider: "cliproxy", displayName: "CLIProxyAPI", windows: [] }),
    classifyError: (_conn, _acc, err) => ({
      kind: "upstream_error",
      retryable: false,
      reason: err.message ?? "err",
      trace: { connectionProfileId: "cliproxy:default" },
    }),
    connectionHealth: () => ({ healthy: true }),
    onDisconnect: async () => {},
    ...overrides,
  };
}

function claudeSnapshot(overrides: Partial<VirtualAccountSnapshot> = {}): VirtualAccountSnapshot {
  return {
    provider: "anthropic",
    accountKind: "subscription",
    ref: "ref-claude-1",
    prefix: "a1",
    servedModels: ["claude-sonnet-5-5", "claude-opus-5-5"],
    servedKinds: ["chat", "image-description", "pdf-reading"],
    display: { email: "claude@example.com", plan: "max", status: "active" },
    label: "CLIProxyAPI",
    observedAt: NOW,
    ...overrides,
  };
}

function codexSnapshot(overrides: Partial<VirtualAccountSnapshot> = {}): VirtualAccountSnapshot {
  return {
    provider: "openai-codex",
    accountKind: "subscription",
    ref: "ref-codex-6",
    prefix: "a6",
    servedModels: ["gpt-6.2-sol", "gpt-image-2"],
    servedKinds: ["chat", "image-description", "pdf-reading", "image-generation"],
    display: { email: "codex@example.com", plan: "plus", status: "active" },
    label: "CLIProxyAPI",
    observedAt: NOW,
    ...overrides,
  };
}

function openaiApiSnapshot(overrides: Partial<VirtualAccountSnapshot> = {}): VirtualAccountSnapshot {
  return {
    provider: "openai",
    accountKind: "api",
    ref: "ref-openai-key-7",
    prefix: "a7",
    servedModels: ["gpt-5"],
    servedKinds: ["chat", "judgement", "image-description", "pdf-reading", "image-generation", "embedding"],
    display: { status: "active" },
    label: "CLIProxyAPI",
    observedAt: NOW,
    ...overrides,
  };
}

function antigravitySnapshot(overrides: Partial<VirtualAccountSnapshot> = {}): VirtualAccountSnapshot {
  return {
    provider: "google-antigravity",
    accountKind: "subscription",
    ref: "ref-ag-8",
    prefix: "a8",
    servedModels: ["gemini-4-neon"],
    servedKinds: ["chat", "image-description", "pdf-reading"],
    wireModelIds: { "gemini-4-neon": "gemini-4-neon-xhigh" },
    modelEfforts: { "gemini-4-neon": { levels: ["low", "medium", "high", "xhigh"], zeroAllowed: false } },
    display: { status: "active" },
    label: "CLIProxyAPI",
    observedAt: NOW,
    ...overrides,
  };
}

describe("adapter-sync: generic VirtualAccountAdapter reconciliation", () => {
  let tmpDir: string;
  let agentDir: string;
  let authPath: string;
  let routingDbPath: string;
  let prevSingleStore: string | undefined;

  beforeEach(() => {
    prevSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p2-1-adapter-sync-"));
    agentDir = path.join(tmpDir, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    authPath = path.join(agentDir, "auth-profiles.json");
    routingDbPath = path.join(tmpDir, "routing.db");
    setRoutingDbPathForTests(routingDbPath);
    fs.writeFileSync(
      authPath,
      JSON.stringify({
        version: 1,
        profiles: {
          "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF },
          "anthropic:direct": { type: "oauth", provider: "anthropic", expires: NOW + 86_400_000 },
        },
        accountPlace: {
          "cliproxy:default": "routable",
          "anthropic:direct": "routable",
        },
      }),
      "utf8",
    );
  });

  afterEach(() => {
    clearVirtualAccountAdaptersForTests();
    clearVirtualAccountModelEffortsForTests();
    clearAdapterSnapshotsForTests();
    clearRuntimeAuthProfileStoreSnapshots();
    clearVirtualAccountMigrationMarkerForTests();
    resetVirtualAccountMigrationForTests();
    resetAdapterNamingForTests();
    resetAdapterAutoNamingForTests();
    resetRouterBackgroundSyncForTests();
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    if (prevSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = prevSingleStore;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const readStore = () => JSON.parse(fs.readFileSync(authPath, "utf8")) as AuthProfileStore;

  it("reconciles <upstream>:via:<adapter>:<prefix>, routes placements by canon accountKind, appends to Default Pool, and sets cliproxy:default not_routable", async () => {
    // Pre-seed Default Pool with direct account first to prove sync appends without reordering.
    writeAccountPool(
      {
        id: "default",
        name: "Default Pool",
        isDefault: true,
        accountOrder: ["anthropic:direct", "cliproxy:default"],
        strategy: { kind: "inherit" },
      },
      { now: NOW },
    );

    const adapter = makeAdapter({
      listAccounts: async () => [claudeSnapshot(), codexSnapshot(), openaiApiSnapshot(), antigravitySnapshot()],
    });
    registerVirtualAccountAdapter(adapter);

    const conn: AdapterConnectionContext = {
      connectionProfileId: "cliproxy:default",
      providerId: "cliproxy",
      baseUrl: "http://127.0.0.1:8317/v1",
      managementRoot: "http://127.0.0.1:8317",
      managementToken: "mgmt-token", // secret-scan-ok: test fixture
    };
    const result = await syncAdapterAccounts({ provider: "cliproxy", agentDir, adapter, conn, now: () => NOW });
    expect(result?.added).toEqual([
      "anthropic:via:cliproxy:a1",
      "openai-codex:via:cliproxy:a6",
      "openai:via:cliproxy:a7",
      "google-antigravity:via:cliproxy:a8",
    ]);
    expect(result?.unpinnedDefaultOff).toBe(true);

    const store = readStore();
    // Subscription virtual accounts start routable for their served kinds.
    expect(readAccountPlace(store, "anthropic:via:cliproxy:a1", "chat")).toBe("routable");
    expect(readAccountPlace(store, "openai-codex:via:cliproxy:a6", "image-generation")).toBe("routable");
    expect(readAccountPlace(store, "google-antigravity:via:cliproxy:a8", "chat")).toBe("routable");

    // Canon "api" virtual accounts stay held not_routable until operator consent.
    expect(readAccountPlace(store, "openai:via:cliproxy:a7", "chat")).toBe("not_routable");
    expect(store.accountKindPlaces?.["openai:via:cliproxy:a7"]?.stepOpenAt).toBe(NOW);

    // Unpinned router connection `cliproxy:default` placed not_routable by default once synced accounts exist.
    expect(store.accountPlace?.["cliproxy:default"]).toBe("not_routable");

    // Existing Default Pool order is preserved and new accounts are appended at the end.
    expect(readDefaultAccountPool()?.accountOrder).toEqual([
      "anthropic:direct",
      "cliproxy:default",
      "anthropic:via:cliproxy:a1",
      "openai-codex:via:cliproxy:a6",
      "openai:via:cliproxy:a7",
      "google-antigravity:via:cliproxy:a8",
    ]);

    // Model effort definitions cached for synthesized Antigravity models.
    expect(getVirtualAccountModelEfforts("google-antigravity")?.get("gemini-4-neon")).toEqual({
      levels: ["low", "medium", "high", "xhigh"],
      zeroAllowed: false,
    });

    // If operator explicitly turns cliproxy:default back on, subsequent syncs respect it.
    store.accountPlace = { ...store.accountPlace, "cliproxy:default": "routable" };
    fs.writeFileSync(authPath, JSON.stringify(store), "utf8");
    clearRuntimeAuthProfileStoreSnapshots();
    const second = await syncAdapterAccounts({ provider: "cliproxy", agentDir, adapter, conn, now: () => NOW + 1000 });
    expect(second?.unpinnedDefaultOff).toBe(false);
    expect(readStore().accountPlace?.["cliproxy:default"]).toBe("routable");
  });

  it("matches by via.ref on 0-model syncs, keeping custom name, pool position, billing, Used-for switches, and Turn off as not_serving", async () => {
    const adapter = makeAdapter({
      listAccounts: async () => [claudeSnapshot(), codexSnapshot()],
    });
    const conn: AdapterConnectionContext = {
      connectionProfileId: "cliproxy:default",
      providerId: "cliproxy",
      baseUrl: "http://127.0.0.1:8317/v1",
    };
    await syncAdapterAccounts({ provider: "cliproxy", agentDir, adapter, conn, now: () => NOW });

    // Operator customizes a1: custom name, pay_per_use billing, Turn off, custom chat place, usage stats.
    const customized = readStore();
    customized.profiles["anthropic:via:cliproxy:a1"] = {
      ...customized.profiles["anthropic:via:cliproxy:a1"],
      metadata: { displayName: "Work Claude Max" },
    };
    customized.ownerBilling = {
      "anthropic:via:cliproxy:a1": { default: { mode: "pay_per_use", at: NOW_ISO, by: "operator" } },
    };
    customized.operatorDisabled = {
      "anthropic:via:cliproxy:a1": { setAt: NOW },
    };
    customized.accountPlace = {
      ...customized.accountPlace,
      "anthropic:via:cliproxy:a1": "not_routable",
    };
    customized.agentUse = {
      "anthropic:via:cliproxy:a1": { allowed: false, at: NOW_ISO, by: "operator" },
    };
    customized.usageStats = {
      "anthropic:via:cliproxy:a1": { lastUsed: NOW - 1000 },
    };
    fs.writeFileSync(authPath, JSON.stringify(customized), "utf8");
    clearRuntimeAuthProfileStoreSnapshots();

    const poolBefore = readDefaultAccountPool()?.accountOrder;

    // Next sync: a1 reports 0 models and no inferred prefix (matched strictly by via.ref!).
    const zeroModelAdapter = makeAdapter({
      listAccounts: async (c) => {
        expect(c.knownPrefixesByRef?.["ref-claude-1"]).toBe("a1");
        return [
          claudeSnapshot({
            prefix: undefined,
            servedModels: [],
            display: { email: "claude@example.com", status: "active" },
          }),
          codexSnapshot(),
        ];
      },
    });

    const syncRes = await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: zeroModelAdapter,
      conn,
      now: () => NOW + 5000,
    });
    expect(syncRes?.removed).toEqual([]);

    const after = readStore();
    const a1 = after.profiles["anthropic:via:cliproxy:a1"] as VirtualAccountCredential;
    expect(a1).toBeDefined();
    expect(a1.servedModels).toEqual([]);
    expect(a1.display?.status).toBe("not_serving");
    expect(a1.metadata?.displayName).toBe("Work Claude Max");
    expect(after.ownerBilling?.["anthropic:via:cliproxy:a1"]?.default?.mode).toBe("pay_per_use");
    expect(after.operatorDisabled?.["anthropic:via:cliproxy:a1"]).toEqual({ setAt: NOW });
    expect(after.accountPlace?.["anthropic:via:cliproxy:a1"]).toBe("not_routable");
    expect(after.agentUse?.["anthropic:via:cliproxy:a1"]).toEqual({ allowed: false, at: NOW_ISO, by: "operator" });
    expect(after.usageStats?.["anthropic:via:cliproxy:a1"]?.lastUsed).toBe(NOW - 1000);
    expect(readDefaultAccountPool()?.accountOrder).toEqual(poolBefore);
  });

  it("drops a removal tombstone when it creates a router account at that id (T-1206)", async () => {
    const before = JSON.parse(fs.readFileSync(authPath, "utf8"));
    before.externalCliRemoved = {
      "anthropic:via:cliproxy:a1": { accountId: "acct-d3", removedAt: NOW - 1000 },
      "openai-codex:default": { accountId: "other", removedAt: NOW - 1000 },
    };
    fs.writeFileSync(authPath, JSON.stringify(before), "utf8");
    clearRuntimeAuthProfileStoreSnapshots();

    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: makeAdapter(),
      snapshots: [claudeSnapshot()],
      now: () => NOW,
    });

    const after = readStore();
    expect(after.profiles["anthropic:via:cliproxy:a1"]?.type).toBe("api_key");
    expect(after.externalCliRemoved?.["anthropic:via:cliproxy:a1"]).toBeUndefined();
    // Another id's tombstone is untouched.
    expect(after.externalCliRemoved?.["openai-codex:default"]).toBeDefined();
  });

  it("changes nothing when adapter.listAccounts throws, and cleans Default Pool when an account is removed upstream", async () => {
    const adapter = makeAdapter({ listAccounts: async () => [claudeSnapshot(), codexSnapshot()] });
    const conn: AdapterConnectionContext = {
      connectionProfileId: "cliproxy:default",
      providerId: "cliproxy",
      baseUrl: "http://127.0.0.1:8317/v1",
    };
    await syncAdapterAccounts({ provider: "cliproxy", agentDir, adapter, conn, now: () => NOW });

    const beforeRaw = fs.readFileSync(authPath, "utf8");
    const failingAdapter = makeAdapter({
      listAccounts: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    expect(
      await syncAdapterAccounts({ provider: "cliproxy", agentDir, adapter: failingAdapter, conn, now: () => NOW }),
    ).toBeUndefined();
    expect(fs.readFileSync(authPath, "utf8")).toBe(beforeRaw);

    // Upstream removes a6 (codex): removed from auth-profiles.json and Default Pool.
    const oneLeftAdapter = makeAdapter({ listAccounts: async () => [claudeSnapshot()] });
    const removedRes = await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: oneLeftAdapter,
      conn,
      now: () => NOW + 10_000,
    });
    expect(removedRes?.removed).toEqual(["openai-codex:via:cliproxy:a6"]);
    expect(readStore().profiles["openai-codex:via:cliproxy:a6"]).toBeUndefined();
    expect(readDefaultAccountPool()?.accountOrder).not.toContain("openai-codex:via:cliproxy:a6");
  });

  it("leaves routing rules as written when a sync drops an account for a moment and the next one brings it back", async () => {
    const conn: AdapterConnectionContext = {
      connectionProfileId: "cliproxy:default",
      providerId: "cliproxy",
      baseUrl: "http://127.0.0.1:8317/v1",
    };
    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: makeAdapter({ listAccounts: async () => [claudeSnapshot(), codexSnapshot()] }),
      conn,
      now: () => NOW,
    });
    const named = "openai-codex/gpt-6.2-astra@openai-codex:via:cliproxy:a6[high]";
    const table = {
      rules: [{ id: "coding", when: [{ provider: "agent" as const, value: "planner" }], use: { models: [named] } }],
      default: { models: ["anthropic/claude-opus-5-5", named] },
    };
    writeRoutingTable(table);
    routingCleanup.calls = [];

    const dropped = await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: makeAdapter({ listAccounts: async () => [claudeSnapshot()] }),
      conn,
      now: () => NOW + 10_000,
    });
    expect(dropped?.removed).toEqual(["openai-codex:via:cliproxy:a6"]);
    expect(readRoutingTable().rules?.[0]?.use).toEqual(table.rules[0]?.use);
    expect(readRoutingTable().default).toEqual(table.default);

    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: makeAdapter({ listAccounts: async () => [claudeSnapshot(), codexSnapshot()] }),
      conn,
      now: () => NOW + 20_000,
    });
    expect(readStore().profiles["openai-codex:via:cliproxy:a6"]).toBeDefined();
    expect(readRoutingTable().rules?.[0]?.use).toEqual(table.rules[0]?.use);
    expect(readRoutingTable().default).toEqual(table.default);
    expect(routingCleanup.calls).toEqual([]);
  });

  it("enforces disconnect confirm, invokes adapter.onDisconnect, and removes synced virtual accounts with parent connection", async () => {
    const onDisconnect = vi.fn(async () => {});
    const adapter = makeAdapter({
      listAccounts: async () => [claudeSnapshot(), codexSnapshot()],
      onDisconnect,
    });
    registerVirtualAccountAdapter(adapter);
    const conn: AdapterConnectionContext = {
      connectionProfileId: "cliproxy:default",
      providerId: "cliproxy",
      baseUrl: "http://127.0.0.1:8317/v1",
    };
    await syncAdapterAccounts({ provider: "cliproxy", agentDir, adapter, conn, now: () => NOW });

    const store = readStore();
    expect(virtualAccountProfilesOf(store, "cliproxy:default").toSorted()).toEqual([
      "anthropic:via:cliproxy:a1",
      "openai-codex:via:cliproxy:a6",
    ]);
    expect(lastAccountProvider("cliproxy:default", store)).toBe("cliproxy");

    // Disconnecting direct `anthropic` MUST NOT delete `anthropic:via:cliproxy:a1`.
    const directDel = await deleteAuthProfilesForProvider({ provider: "anthropic", agentDir });
    expect(directDel.status).toBe("updated");
    if (directDel.status === "updated") {
      expect(directDel.removedProfiles).toEqual(["anthropic:direct"]);
    }
    expect(readStore().profiles["anthropic:via:cliproxy:a1"]).toBeDefined();

    // Direct notifyAdapterOnDisconnect invokes adapter.onDisconnect.
    await notifyAdapterOnDisconnect({
      provider: "cliproxy",
      connectionProfileId: "cliproxy:default",
      adapter,
    });
    expect(onDisconnect).toHaveBeenCalledTimes(1);

    // Seed cached store.accounts entries for the router's virtual profiles; disconnecting must drop them (P1-3).
    const beforeDisconnect = readStore() as AuthProfileStore & {
      accounts?: Record<string, { planLabel?: string; details?: { viaRef?: string } }>;
    };
    beforeDisconnect.accounts = {
      "anthropic:via:cliproxy:a1": { planLabel: "Claude Max 20x", details: { viaRef: "ref-claude-1" } },
      "openai-codex:via:cliproxy:a6": { planLabel: "ChatGPT Plus", details: { viaRef: "ref-codex-6" } },
    };
    fs.writeFileSync(authPath, JSON.stringify(beforeDisconnect), "utf8");
    clearRuntimeAuthProfileStoreSnapshots();

    // Disconnecting `cliproxy` removes parent + all its `:via:cliproxy:*` virtual accounts (and marks them derived).
    const routerDel = await deleteAuthProfilesForProvider({ provider: "cliproxy", agentDir });
    expect(routerDel.status).toBe("updated");
    if (routerDel.status === "updated") {
      expect(routerDel.removedProfiles.toSorted()).toEqual([
        "anthropic:via:cliproxy:a1",
        "cliproxy:default",
        "openai-codex:via:cliproxy:a6",
      ]);
      expect(routerDel.derivedProfiles.toSorted()).toEqual([
        "anthropic:via:cliproxy:a1",
        "openai-codex:via:cliproxy:a6",
      ]);
    }
    const afterDisconnect = readStore() as AuthProfileStore & { accounts?: Record<string, unknown> };
    expect(Object.keys(afterDisconnect.profiles)).toEqual([]);
    expect(afterDisconnect.accounts?.["anthropic:via:cliproxy:a1"]).toBeUndefined();
    expect(afterDisconnect.accounts?.["openai-codex:via:cliproxy:a6"]).toBeUndefined();
  });

  it("refuses solo removal of a virtual account in handleOnboardAuthRemove", async () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF },
      },
    };
    applyAdapterAccountsToStore(store, {
      adapterId: "cliproxy",
      provider: "cliproxy",
      snapshots: [claudeSnapshot()],
      now: NOW,
    });
    fs.writeFileSync(authPath, JSON.stringify(store), "utf8");
    clearRuntimeAuthProfileStoreSnapshots();

    // Non-single-store stateDir layout: <stateDir>/agents/main/agent/auth-profiles.json
    const stateDir = path.join(tmpDir, "state");
    const mainAgentDir = path.join(stateDir, "agents", "main", "agent");
    fs.mkdirSync(mainAgentDir, { recursive: true });
    fs.copyFileSync(authPath, path.join(mainAgentDir, "auth-profiles.json"));

    const res = await handleOnboardAuthRemove({
      profileId: "anthropic:via:cliproxy:a1",
      stateDir,
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });
    expect(res).toEqual({ ok: false, error: ROUTER_DERIVED_REMOVE_REFUSED });
  });

  it("generalizes background-sync to iterate any registered VirtualAccountAdapter connection", async () => {
    const customAdapter = makeAdapter({ id: "custom-router" });
    registerVirtualAccountAdapter(customAdapter);

    const records: ProviderRecord[] = [
      {
        id: "my-custom",
        type: "custom-router",
        baseUrl: "http://127.0.0.1:9000/v1",
        api: "openai-completions",
        enabled: true,
        discovery: false,
        position: 0,
        meta: {},
      },
      {
        id: "disabled-custom",
        type: "custom-router",
        baseUrl: "http://127.0.0.1:9001/v1",
        api: "openai-completions",
        enabled: false,
        discovery: false,
        position: 1,
        meta: {},
      },
    ];
    expect(listConnectedRouterIds(() => records)).toEqual(["my-custom"]);

    const syncedIds: string[] = [];
    const pass = await runRouterBackgroundSync({
      listRouterIds: () => listConnectedRouterIds(() => records),
      syncRouter: async (id) => {
        syncedIds.push(id);
        return { read: "ok" };
      },
    });
    expect(pass).toEqual({ routers: 1, synced: 1, skipped: 0, failed: 0, failedIds: [] });
    expect(syncedIds).toEqual(["my-custom"]);
  });

  it("delegates account naming through VirtualAccountAdapter.nameAccounts and skips existing virtual prefixes", async () => {
    const plan = planAdapterAccountNames({
      provider: "cliproxy",
      snapshots: [
        claudeSnapshot({ ref: "ref-1", prefix: "a1" }),
        codexSnapshot({ ref: "ref-2", prefix: undefined }),
        openaiApiSnapshot({ ref: "ref-3", prefix: undefined, servedModels: [] }), // 0-model -> unknown, not named
      ],
      nextNumber: 1,
      storedProfileIds: new Set(["openai-codex:via:cliproxy:a2"]),
    });
    expect(plan.refs).toEqual(["ref-2"]);
    expect(plan.preferredPrefixes).toEqual({ "ref-2": "a3" });
    expect(plan.nextNumber).toBe(4);

    let listedAfterWrite = false;
    const nameCalls: Array<{ refs: string[]; preferred?: Readonly<Record<string, string>> }> = [];
    const adapter = makeAdapter({
      listAccounts: async () =>
        listedAfterWrite
          ? [claudeSnapshot({ ref: "ref-1", prefix: "a1" }), codexSnapshot({ ref: "ref-2", prefix: "a3" })]
          : [claudeSnapshot({ ref: "ref-1", prefix: "a1" }), codexSnapshot({ ref: "ref-2", prefix: undefined })],
      nameAccounts: async (conn, refs) => {
        nameCalls.push({ refs, preferred: conn.preferredPrefixes });
        listedAfterWrite = true;
        return { ok: true, results: [{ ref: "ref-2", prefix: "a3", outcome: "named" }] };
      },
    });
    let savedRecord: ProviderRecord | undefined;
    const providerRecord: ProviderRecord = {
      id: "cliproxy",
      type: "cliproxy",
      baseUrl: "http://127.0.0.1:8317/v1",
      api: "openai-completions",
      enabled: true,
      discovery: true,
      position: 0,
      meta: {
        routerPanel: {
          managementKeyVaultItemId: "item-mgmt",
          nextAccountNumber: 1,
          namingConsent: { routerRoot: "http://127.0.0.1:8317", managementKeyVaultItemId: "item-mgmt" },
        },
      },
    };
    const naming = await nameAdapterAccounts(
      "cliproxy",
      { by: "operator", grantConsent: true, skipRefresh: true },
      {
        getProvider: () => savedRecord ?? providerRecord,
        saveProvider: (rec) => {
          savedRecord = rec;
        },
        resolveAdapter: () => adapter,
        resolveKey: async () => ({ ok: true, secret: "mgmt-secret", routerRoot: "http://127.0.0.1:8317" }), // secret-scan-ok: test fixture
        storedProfileIds: () => new Set(["openai-codex:via:cliproxy:a2"]),
        now: () => NOW,
        sleep: async () => {},
      },
    );
    expect(naming.ok).toBe(true);
    if (naming.ok) {
      expect(naming.named).toEqual([{ ref: "ref-2", prefix: "a3" }]);
    }
    expect(nameCalls).toEqual([{ refs: ["ref-2"], preferred: { "ref-2": "a3" } }]);

    // autoNameAdapterAccountsAfterRead respects missing consent and calls nothing.
    const unconsentedRecord: ProviderRecord = {
      ...providerRecord,
      meta: { routerPanel: { managementKeyVaultItemId: "item-mgmt" } },
    };
    const autoNameSpy = vi.fn();
    await autoNameAdapterAccountsAfterRead(
      "cliproxy",
      {
        observedAt: NOW,
        accounts: [
          {
            ref: "ref-2",
            type: "codex",
            signIn: true,
            disabled: false,
            unavailable: false,
            requiresSignIn: false,
            quotaBlocked: false,
            cooldowns: [],
            models: [{ id: "gpt-6.2-sol" }],
          },
        ],
      },
      {
        getProvider: () => unconsentedRecord,
        nameAccounts: autoNameSpy,
        now: () => NOW,
      },
    );
    expect(autoNameSpy).not.toHaveBeenCalled();
  });

  it("clears stale consent, billing, placements, and metadata when a different via.ref replaces the same provider/prefix", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF },
      },
    };
    applyAdapterAccountsToStore(store, {
      adapterId: "cliproxy",
      provider: "cliproxy",
      snapshots: [
        claudeSnapshot({ ref: "ref-old", prefix: "a1" }),
        openaiApiSnapshot({ ref: "ref-api-old", prefix: "a7" }),
      ],
      now: NOW,
    });
    const subId = "anthropic:via:cliproxy:a1";
    const apiId = "openai:via:cliproxy:a7";
    const existingSub = store.profiles[subId] as VirtualAccountCredential;
    const existingApi = store.profiles[apiId] as VirtualAccountCredential;
    store.profiles[subId] = { ...existingSub, metadata: { displayName: "Old Claude Owner" } };
    store.profiles[apiId] = { ...existingApi, metadata: { displayName: "Old OpenAI Key" } };
    store.accountYes = {
      [subId]: { chat: { at: NOW, by: "operator", via: "page", phrase: "in_your_plan" } },
      [apiId]: { chat: { at: NOW, by: "operator", via: "page", phrase: "in_your_plan" } },
    };
    store.ownerBilling = {
      [subId]: { default: { mode: "pay_per_use", at: NOW_ISO, by: "operator" } },
      [apiId]: { default: { mode: "flat_rate", at: NOW_ISO, by: "operator" } },
    };
    store.accountPlace = { [subId]: "routable", [apiId]: "routable" };
    store.accountKindPlaces = { [subId]: { places: { "image-description": "routable" } } };
    store.operatorDisabled = { [subId]: { setAt: NOW }, [apiId]: { setAt: NOW } };
    store.usageStats = { [subId]: { lastUsed: NOW - 500 }, [apiId]: { lastUsed: NOW - 500 } };

    // Different upstream accounts take the exact same providers + prefixes.
    const res = applyAdapterAccountsToStore(store, {
      adapterId: "cliproxy",
      provider: "cliproxy",
      snapshots: [
        claudeSnapshot({ ref: "ref-new", prefix: "a1" }),
        openaiApiSnapshot({ ref: "ref-api-new", prefix: "a7" }),
      ],
      now: NOW + 1000,
    });

    expect(res.added.toSorted()).toEqual([subId, apiId]);
    const replacedSub = store.profiles[subId] as VirtualAccountCredential;
    const replacedApi = store.profiles[apiId] as VirtualAccountCredential;
    expect(replacedSub.via.ref).toBe("ref-new");
    expect(replacedSub.metadata?.displayName).toBeUndefined();
    expect(store.accountYes?.[subId]).toBeUndefined();
    expect(store.ownerBilling?.[subId]).toBeUndefined();
    expect(store.operatorDisabled?.[subId]).toBeUndefined();
    expect(store.usageStats?.[subId]).toBeUndefined();

    // Billing-capable API replacement is freshly enrolled with holdBillingUses: true (`not_routable`).
    expect(replacedApi.via.ref).toBe("ref-api-new");
    expect(replacedApi.metadata?.displayName).toBeUndefined();
    expect(store.accountYes?.[apiId]).toBeUndefined();
    expect(store.ownerBilling?.[apiId]).toBeUndefined();
    expect(store.operatorDisabled?.[apiId]).toBeUndefined();
    expect(store.usageStats?.[apiId]).toBeUndefined();
    expect(readAccountPlace(store, apiId, "chat")).toBe("not_routable");
  });

  it("preserves operator accountKindPlaces on a 0-model snapshot with empty or reduced servedKinds", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF },
      },
    };
    applyAdapterAccountsToStore(store, {
      adapterId: "cliproxy",
      provider: "cliproxy",
      snapshots: [claudeSnapshot()],
      now: NOW,
    });
    const id = "anthropic:via:cliproxy:a1";
    store.accountKindPlaces = {
      [id]: {
        places: { "image-description": "routable", "pdf-reading": "routable" },
      },
    };

    applyAdapterAccountsToStore(store, {
      adapterId: "cliproxy",
      provider: "cliproxy",
      snapshots: [claudeSnapshot({ prefix: undefined, servedModels: [], servedKinds: [] })],
      now: NOW + 1000,
    });

    expect(store.accountKindPlaces?.[id]?.places).toEqual({
      "image-description": "routable",
      "pdf-reading": "routable",
    });
  });

  it("rewrites account_pools in place, updates harnessPool:*, and records migrated_profiles when a prefix changes", async () => {
    const conn: AdapterConnectionContext = {
      connectionProfileId: "cliproxy:default",
      providerId: "cliproxy",
      baseUrl: "http://127.0.0.1:8317/v1",
    };
    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: makeAdapter({ listAccounts: async () => [claudeSnapshot({ prefix: "a1" }), codexSnapshot()] }),
      conn,
      now: () => NOW,
    });

    const handle = openRoutingStoreHandle();
    if (!handle) {
      throw new Error("expected open routing store handle");
    }
    handle.db
      .prepare("INSERT OR REPLACE INTO routing_settings (key, value_json) VALUES (?, ?)")
      .run(
        "harnessPool:claude",
        JSON.stringify({ accounts: [{ profileId: "anthropic:via:cliproxy:a1", label: "a1" }], out: [] }),
      );

    const poolBefore = readDefaultAccountPool()?.accountOrder ?? [];
    const oldIdx = poolBefore.indexOf("anthropic:via:cliproxy:a1");
    expect(oldIdx).toBeGreaterThanOrEqual(0);

    // Same via.ref ("ref-claude-1") changes prefix from a1 -> a9.
    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: makeAdapter({ listAccounts: async () => [claudeSnapshot({ prefix: "a9" }), codexSnapshot()] }),
      conn,
      now: () => NOW + 5000,
    });

    const poolAfter = readDefaultAccountPool()?.accountOrder ?? [];
    expect(poolAfter[oldIdx]).toBe("anthropic:via:cliproxy:a9");
    expect(poolAfter).not.toContain("anthropic:via:cliproxy:a1");
    expect(lookupMigratedProfile("anthropic:via:cliproxy:a1")).toBe("anthropic:via:cliproxy:a9");
    const harnessRow = handle.db
      .prepare("SELECT value_json FROM routing_settings WHERE key = ?")
      .get("harnessPool:claude") as { value_json: string };
    expect(JSON.parse(harnessRow.value_json).accounts[0].profileId).toBe("anthropic:via:cliproxy:a9");
  });

  it("retires the move's leftovers after a sync that moved accounts, and not after one that moved none", async () => {
    const legacyStore: AuthProfileStore = {
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF },
        "cliproxy:a1": {
          type: "api_key",
          provider: "cliproxy",
          keyRef: KEY_REF,
          metadata: { routerDerivedFrom: "cliproxy:default", routerPrefix: "a1", routerRef: "ref-claude-1" },
        },
      },
    };
    const result = (
      status: "migrated" | "store_unavailable",
      migratedCount: number,
    ): VirtualAccountMigrationResult => ({
      status,
      migratedCount,
      migratedProfiles: migratedCount > 0 ? { "cliproxy:a1": "anthropic:via:cliproxy:a1" } : {},
      migratedModelRefs: {},
      failedClosedIds: [],
      deferredProfileIds: [],
      pendingOfflineConnections: status === "store_unavailable" ? ["cliproxy:default"] : [],
    });
    const retireLeftovers = vi.fn(async () => ({ stubIds: [], pluginKeys: [], providerOrder: false }));

    fs.writeFileSync(authPath, JSON.stringify(legacyStore), "utf8");
    clearRuntimeAuthProfileStoreSnapshots();
    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: makeAdapter(),
      snapshots: [claudeSnapshot()],
      migrate: async () => result("migrated", 0),
      retireLeftovers,
      now: () => NOW,
    });
    expect(retireLeftovers).not.toHaveBeenCalled();

    fs.writeFileSync(authPath, JSON.stringify(legacyStore), "utf8");
    clearRuntimeAuthProfileStoreSnapshots();
    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: makeAdapter(),
      snapshots: [claudeSnapshot()],
      migrate: async () => result("migrated", 1),
      retireLeftovers,
      now: () => NOW,
    });
    expect(retireLeftovers).toHaveBeenCalledTimes(1);
  });

  it("stops normal sync when migration for the current parent fails or stays pending, and refuses mismatched key.routerRoot", async () => {
    const legacyStore: AuthProfileStore = {
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF },
        "cliproxy:a1": {
          type: "api_key",
          provider: "cliproxy",
          keyRef: KEY_REF,
          metadata: { routerDerivedFrom: "cliproxy:default", routerPrefix: "a1", routerRef: "ref-claude-1" },
        },
      },
    };
    fs.writeFileSync(authPath, JSON.stringify(legacyStore), "utf8");
    clearRuntimeAuthProfileStoreSnapshots();

    const pendingRes = await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: makeAdapter(),
      snapshots: [claudeSnapshot()],
      migrate: async () => ({
        status: "store_unavailable",
        migratedCount: 0,
        migratedProfiles: {},
        migratedModelRefs: {},
        failedClosedIds: [],
        deferredProfileIds: ["cliproxy:a1"],
        pendingOfflineConnections: ["cliproxy:default"],
      }),
      now: () => NOW,
    });
    expect(pendingRes).toBeUndefined();
    expect(readStore().profiles["cliproxy:a1"]).toBeDefined();
    expect(readStore().profiles["anthropic:via:cliproxy:a1"]).toBeUndefined();

    // Security: refuse credentialed listAccounts when Vault key.routerRoot differs from record.baseUrl root.
    const listSpy = vi.fn(async () => [claudeSnapshot()]);
    const mismatchRes = await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: makeAdapter({ listAccounts: listSpy }),
      getProvider: () => ({
        id: "cliproxy",
        type: "cliproxy",
        baseUrl: "http://127.0.0.1:8317/v1",
        api: "openai-completions",
        enabled: true,
        discovery: true,
        position: 0,
        meta: { routerPanel: { managementKeyVaultItemId: "item-mgmt" } },
      }),
      resolveManagementKey: async () => ({
        ok: true,
        secret: "mgmt-secret", // secret-scan-ok: test fixture
        routerRoot: "https://different-router.example.test",
      }),
      now: () => NOW,
    });
    expect(mismatchRes).toBeUndefined();
    expect(listSpy).not.toHaveBeenCalled();
  });

  it("deleteAuthProfilesForProvider removes only the deleted router's children when two router IDs share one adapter", async () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:direct": { type: "api_key", provider: "anthropic", keyRef: KEY_REF },
        "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF },
        "cliproxy-work:default": { type: "api_key", provider: "cliproxy-work", keyRef: KEY_REF },
      },
    };
    applyAdapterAccountsToStore(store, {
      adapterId: "cliproxy",
      provider: "cliproxy",
      connectionProfileId: "cliproxy:default",
      snapshots: [claudeSnapshot({ ref: "ref-a1", prefix: "a1" })],
      now: NOW,
    });
    applyAdapterAccountsToStore(store, {
      adapterId: "cliproxy",
      provider: "cliproxy-work",
      connectionProfileId: "cliproxy-work:default",
      snapshots: [claudeSnapshot({ ref: "ref-b1", prefix: "b1" })],
      now: NOW,
    });
    fs.writeFileSync(authPath, JSON.stringify(store), "utf8");
    clearRuntimeAuthProfileStoreSnapshots();

    const del = await deleteAuthProfilesForProvider({ provider: "cliproxy", agentDir });
    expect(del.status).toBe("updated");
    if (del.status === "updated") {
      expect(del.removedProfiles.toSorted()).toEqual(["anthropic:via:cliproxy:a1", "cliproxy:default"]);
      expect(del.derivedProfiles).toEqual(["anthropic:via:cliproxy:a1"]);
    }

    const remaining = Object.keys(readStore().profiles).toSorted();
    expect(remaining).toEqual(["anthropic:direct", "anthropic:via:cliproxy:b1", "cliproxy-work:default"]);
  });

  it("handles a1 <-> a2 prefix swap cleanly in both snapshot enumeration orders without cross-contaminating consent or writing cyclic redirects", async () => {
    const idA1 = "anthropic:via:cliproxy:a1";
    const idA2 = "anthropic:via:cliproxy:a2";
    const snapAAtA2 = claudeSnapshot({ ref: "ref-a", prefix: "a2" });
    const snapBAtA1 = claudeSnapshot({ ref: "ref-b", prefix: "a1" });

    for (const order of [
      [snapAAtA2, snapBAtA1],
      [snapBAtA1, snapAAtA2],
    ]) {
      const store: AuthProfileStore = {
        version: 1,
        profiles: {
          "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF },
        },
      };
      applyAdapterAccountsToStore(store, {
        adapterId: "cliproxy",
        provider: "cliproxy",
        snapshots: [claudeSnapshot({ ref: "ref-a", prefix: "a1" }), claudeSnapshot({ ref: "ref-b", prefix: "a2" })],
        now: NOW,
      });
      const credA = store.profiles[idA1] as VirtualAccountCredential;
      const credB = store.profiles[idA2] as VirtualAccountCredential;
      store.profiles[idA1] = { ...credA, metadata: { displayName: "Account A" } };
      store.profiles[idA2] = { ...credB, metadata: { displayName: "Account B" } };
      store.accountYes = {
        [idA1]: { chat: { at: NOW - 1000, by: "operator", via: "page", phrase: "in_your_plan" } },
      };
      store.ownerBilling = {
        [idA1]: { default: { mode: "flat_rate", at: NOW_ISO, by: "operator" } },
        [idA2]: { default: { mode: "pay_per_use", at: NOW_ISO, by: "operator" } },
      };
      store.accountPlace = { [idA1]: "routable", [idA2]: "not_routable" };

      const swapRes = applyAdapterAccountsToStore(store, {
        adapterId: "cliproxy",
        provider: "cliproxy",
        snapshots: order,
        now: NOW + 1000,
      });
      expect(swapRes.removed).toEqual([]);

      const afterA = store.profiles[idA2] as VirtualAccountCredential;
      const afterB = store.profiles[idA1] as VirtualAccountCredential;
      expect(afterA?.via.ref).toBe("ref-a");
      expect(afterA?.metadata?.displayName).toBe("Account A");
      expect(store.accountYes?.[idA2]?.chat?.phrase).toBe("in_your_plan");
      expect(store.ownerBilling?.[idA2]?.default?.mode).toBe("flat_rate");
      expect(store.accountPlace?.[idA2]).toBe("routable");

      expect(afterB?.via.ref).toBe("ref-b");
      expect(afterB?.metadata?.displayName).toBe("Account B");
      expect(store.accountYes?.[idA1]).toBeUndefined();
      expect(store.ownerBilling?.[idA1]?.default?.mode).toBe("pay_per_use");
      expect(store.accountPlace?.[idA1]).toBe("not_routable");
    }

    // End-to-end syncAdapterAccounts swap: swaps pool slots cleanly AND writes ZERO cyclic redirects.
    const conn: AdapterConnectionContext = {
      connectionProfileId: "cliproxy:default",
      providerId: "cliproxy",
      baseUrl: "http://127.0.0.1:8317/v1",
    };
    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: makeAdapter({
        listAccounts: async () => [
          claudeSnapshot({ ref: "ref-a", prefix: "a1" }),
          claudeSnapshot({ ref: "ref-b", prefix: "a2" }),
        ],
      }),
      conn,
      now: () => NOW,
    });
    const poolBefore = readDefaultAccountPool()?.accountOrder ?? [];
    const idxA1Before = poolBefore.indexOf(idA1);
    const idxA2Before = poolBefore.indexOf(idA2);
    expect(idxA1Before).toBeGreaterThanOrEqual(0);
    expect(idxA2Before).toBeGreaterThanOrEqual(0);

    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: makeAdapter({ listAccounts: async () => [snapAAtA2, snapBAtA1] }),
      conn,
      now: () => NOW + 2000,
    });
    const poolAfter = readDefaultAccountPool()?.accountOrder ?? [];
    expect(poolAfter[idxA1Before]).toBe(idA2);
    expect(poolAfter[idxA2Before]).toBe(idA1);
    // Neither swapped live ID is written as a cyclic redirect in migrated_profiles.
    expect(lookupMigratedProfile(idA1)).toBeUndefined();
    expect(lookupMigratedProfile(idA2)).toBeUndefined();
  });

  it("clears store.accounts[profileId] on vacate, removal, and orphan cleanup while preserving it across prefix rename (P1-3)", () => {
    type StoreWithAccounts = AuthProfileStore & {
      accounts?: Record<string, { planLabel?: string; details?: { viaRef?: string } }>;
    };
    const store: StoreWithAccounts = {
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF },
      },
    };
    applyAdapterAccountsToStore(store, {
      adapterId: "cliproxy",
      provider: "cliproxy",
      snapshots: [claudeSnapshot({ ref: "ref-a1", prefix: "a1" }), codexSnapshot({ ref: "ref-a6", prefix: "a6" })],
      now: NOW,
    });
    store.accounts = {
      "anthropic:via:cliproxy:a1": { planLabel: "Claude Max 20x", details: { viaRef: "ref-a1" } },
      "openai-codex:via:cliproxy:a6": { planLabel: "ChatGPT Plus", details: { viaRef: "ref-a6" } },
    };

    // Rename a1 -> a9 (same via.ref), remove a6: a1's account entry moves to a9; a6's entry is deleted.
    applyAdapterAccountsToStore(store, {
      adapterId: "cliproxy",
      provider: "cliproxy",
      snapshots: [claudeSnapshot({ ref: "ref-a1", prefix: "a9" })],
      now: NOW + 1000,
    });
    expect(store.accounts["anthropic:via:cliproxy:a1"]).toBeUndefined();
    expect(store.accounts["anthropic:via:cliproxy:a9"]).toEqual({
      planLabel: "Claude Max 20x",
      details: { viaRef: "ref-a1" },
    });
    expect(store.accounts["openai-codex:via:cliproxy:a6"]).toBeUndefined();

    // Replace a9 with a different via.ref ("ref-a9-new"): stale account entry is deleted on vacate.
    applyAdapterAccountsToStore(store, {
      adapterId: "cliproxy",
      provider: "cliproxy",
      snapshots: [claudeSnapshot({ ref: "ref-a9-new", prefix: "a9" })],
      now: NOW + 2000,
    });
    expect(store.accounts["anthropic:via:cliproxy:a9"]).toBeUndefined();

    // Orphan cleanup when parent connection disappears also removes store.accounts[profileId].
    store.accounts["anthropic:via:cliproxy:a9"] = { planLabel: "Claude Max 5x", details: { viaRef: "ref-a9-new" } };
    delete store.profiles["cliproxy:default"];
    applyAdapterAccountsToStore(store, {
      adapterId: "cliproxy",
      provider: "cliproxy",
      snapshots: [claudeSnapshot({ ref: "ref-a9-new", prefix: "a9" })],
      now: NOW + 3000,
    });
    expect(store.profiles["anthropic:via:cliproxy:a9"]).toBeUndefined();
    expect(store.accounts["anthropic:via:cliproxy:a9"]).toBeUndefined();
  });

  it("restores a vanished router copy to its saved pool position and harnessPool when its via.ref returns (P2-1)", async () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF },
        "anthropic:direct": { type: "api_key", provider: "anthropic", keyRef: KEY_REF },
        "anthropic:g1-first": { type: "api_key", provider: "anthropic", keyRef: KEY_REF },
        "anthropic:g1-last": { type: "api_key", provider: "anthropic", keyRef: KEY_REF },
      },
    };
    const copySnap = claudeSnapshot({ ref: "ref-g1-copy", prefix: "a1" });
    applyAdapterAccountsToStore(store, {
      adapterId: "cliproxy",
      provider: "cliproxy",
      connectionProfileId: "cliproxy:default",
      snapshots: [copySnap],
      now: NOW,
    });
    fs.writeFileSync(authPath, JSON.stringify(store), "utf8");
    clearRuntimeAuthProfileStoreSnapshots();

    const copyId = "anthropic:via:cliproxy:a1";
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["anthropic:direct"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: ["anthropic:g1-first", copyId, "anthropic:g1-last"],
      strategy: { kind: "inherit" },
    });
    writeHarnessPoolValue("claude", {
      accounts: [
        { profileId: "anthropic:g1-first", source: "direct" },
        { profileId: copyId, source: "router" },
      ],
      out: [],
    });

    const conn: AdapterConnectionContext = {
      connectionProfileId: "cliproxy:default",
      providerId: "cliproxy",
      baseUrl: "http://127.0.0.1:8317/v1",
    };

    // Pass 1: copy vanishes from upstream snapshot -> removed from G1 and harnessPool while absent.
    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: makeAdapter({ listAccounts: async () => [] }),
      conn,
      now: () => NOW + 1000,
    });
    expect(readAccountPool("g1")?.accountOrder).toEqual(["anthropic:g1-first", "anthropic:g1-last"]);
    expect(readDefaultAccountPool()?.accountOrder).toEqual(["anthropic:direct"]);
    expect(readHarnessPoolValue("claude")).toEqual({
      accounts: [{ profileId: "anthropic:g1-first", source: "direct" }],
      out: [],
    });

    // Pass 2: same via.ref returns under a new prefix (a9), alongside a brand-new copy (a2).
    const returningId = "anthropic:via:cliproxy:a9";
    const brandNewId = "openai-codex:via:cliproxy:a2";
    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: makeAdapter({
        listAccounts: async () => [
          claudeSnapshot({ ref: "ref-g1-copy", prefix: "a9" }),
          codexSnapshot({ ref: "ref-brand-new", prefix: "a2" }),
        ],
      }),
      conn,
      now: () => NOW + 2000,
    });

    // Returning copy goes back to G1 at its original position (never Default), and restores its harnessPool entry.
    // On a multi-pool install (Default + G1), brand-new unclaimed router copy stays unrouted (never Default, T-1215).
    expect(readAccountPool("g1")?.accountOrder).toEqual(["anthropic:g1-first", returningId, "anthropic:g1-last"]);
    expect(readDefaultAccountPool()?.accountOrder).toEqual(["anthropic:direct"]);
    expect(readAccountPool("g1")?.accountOrder).not.toContain(brandNewId);
    expect(readHarnessPoolValue("claude")).toEqual({
      accounts: [
        { profileId: "anthropic:g1-first", source: "direct" },
        { profileId: returningId, source: "router" },
      ],
      out: [],
    });
  });

  it("briefly emptying a provider during router sync leaves its bare routing rows and model switches untouched (T-1209)", async () => {
    routingCleanup.providerCalls = [];
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF },
      },
    };
    applyAdapterAccountsToStore(store, {
      adapterId: "cliproxy",
      provider: "cliproxy",
      connectionProfileId: "cliproxy:default",
      snapshots: [claudeSnapshot({ ref: "ref-only-claude", prefix: "a1" })],
      now: NOW,
    });
    fs.writeFileSync(authPath, JSON.stringify(store), "utf8");
    clearRuntimeAuthProfileStoreSnapshots();
    writeRoutingTable({
      default: { models: ["anthropic/claude-opus-5-5", "openai-codex/gpt-6-sol"] },
      rules: [
        {
          id: "agent-main",
          when: [{ provider: "agent", value: "main" }],
          use: { models: ["anthropic/claude-sonnet-5-5"] },
        },
      ],
    });
    setModelSwitch("chat", "anthropic/claude-opus-5-5", "never");

    const conn: AdapterConnectionContext = {
      connectionProfileId: "cliproxy:default",
      providerId: "cliproxy",
      baseUrl: "http://127.0.0.1:8317/v1",
    };

    // Sync returns empty list, leaving zero anthropic profiles in auth-profiles.json.
    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: makeAdapter({ listAccounts: async () => [] }),
      conn,
      now: () => NOW + 1000,
    });

    expect(routingCleanup.providerCalls).toEqual([]);
    expect(readRoutingTable().default).toEqual({ models: ["anthropic/claude-opus-5-5", "openai-codex/gpt-6-sol"] });
    expect(readRoutingTable().rules?.[0]?.use).toEqual({ models: ["anthropic/claude-sonnet-5-5"] });
    expect(readModelSwitches("chat").blocked).toEqual(["anthropic/claude-opus-5-5"]);
  });

  it("places usable newly synced accounts ahead of durably unusable ones without reordering existing Default Pool entries (T-1209)", async () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF },
        "openai:direct": { type: "api_key", provider: "openai", keyRef: KEY_REF },
      },
      accountPlace: { "cliproxy:default": "routable" },
    };
    fs.writeFileSync(authPath, JSON.stringify(store), "utf8");
    clearRuntimeAuthProfileStoreSnapshots();

    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["openai:direct"],
      strategy: { kind: "inherit" },
    });
    writeRoutingTable({
      default: { models: ["cliproxy/claude-sonnet-5-5"] },
    });

    const conn: AdapterConnectionContext = {
      connectionProfileId: "cliproxy:default",
      providerId: "cliproxy",
      baseUrl: "http://127.0.0.1:8317/v1",
    };

    // Router enumerates signed-out d2, not-serving d3, and disabled d4 BEFORE active d1.
    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: makeAdapter({
        listAccounts: async () => [
          claudeSnapshot({
            ref: "ref-d2-signed-out",
            prefix: "a1",
            display: { email: "d2@example.com", status: "sign_in_failed" },
          }),
          claudeSnapshot({
            ref: "ref-d3-not-serving",
            prefix: "a2",
            display: { email: "d3@example.com", status: "not_serving" },
          }),
          claudeSnapshot({
            ref: "ref-d4-disabled",
            prefix: "a3",
            display: { email: "d4@example.com", status: "disabled_upstream" },
          }),
          claudeSnapshot({
            ref: "ref-d1-active",
            prefix: "a4",
            display: { email: "d1@example.com", status: "active" },
          }),
        ],
      }),
      conn,
      now: () => NOW,
    });

    // Existing operator order ("openai:direct") stays first; usable a4 (d1) lands ahead of a1/a2/a3.
    expect(readDefaultAccountPool()?.accountOrder).toEqual([
      "openai:direct",
      "anthropic:via:cliproxy:a4",
      "anthropic:via:cliproxy:a1",
      "anthropic:via:cliproxy:a2",
      "anthropic:via:cliproxy:a3",
    ]);

    // Default order rewrite puts usable a4 (d1) FIRST, never signed-out a1 (d2).
    const defaultModels = (readRoutingTable().default as { models?: string[] } | undefined)?.models ?? [];
    expect(defaultModels[0]).toBe("anthropic/claude-sonnet-5-5@anthropic:via:cliproxy:a4");
  });

  it("keeps a temporarily cooling account in its saved order and Default Pool position (P2-2)", async () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF },
      },
      accountPlace: { "cliproxy:default": "routable" },
      usageStats: {
        "anthropic:via:cliproxy:a1": { cooldownUntil: NOW + 3_600_000 },
      },
    };
    fs.writeFileSync(authPath, JSON.stringify(store), "utf8");
    clearRuntimeAuthProfileStoreSnapshots();

    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: "Default Pool",
      isDefault: true,
      accountOrder: [],
      strategy: { kind: "inherit" },
    });
    writeRoutingTable({
      default: { models: ["cliproxy/claude-sonnet-5-5"] },
    });

    const conn: AdapterConnectionContext = {
      connectionProfileId: "cliproxy:default",
      providerId: "cliproxy",
      baseUrl: "http://127.0.0.1:8317/v1",
    };

    // a1 is temporarily cooling (both usageStats.cooldownUntil and router nextRetryAt),
    // while a2 is active. Cooldown belongs to runtime failover, not permanent saved order.
    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: makeAdapter({
        listAccounts: async () => [
          claudeSnapshot({
            ref: "ref-a1-cooling",
            prefix: "a1",
            nextRetryAt: NOW + 3_600_000,
            display: { email: "a1@example.com", status: "active" },
          }),
          claudeSnapshot({
            ref: "ref-a2-active",
            prefix: "a2",
            display: { email: "a2@example.com", status: "active" },
          }),
        ],
      }),
      conn,
      now: () => NOW,
    });

    expect(readDefaultAccountPool()?.accountOrder).toEqual(["anthropic:via:cliproxy:a1", "anthropic:via:cliproxy:a2"]);
    const defaultModels = (readRoutingTable().default as { models?: string[] } | undefined)?.models ?? [];
    expect(defaultModels[0]).toBe("anthropic/claude-sonnet-5-5@anthropic:via:cliproxy:a1");
  });

  it("never re-issues removed account numbers after router disconnect + reconnect, while a returning named account resumes", async () => {
    const prevSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "1";
    recheckAuthSingleStoreEnabled();
    try {
      // Previous router had a1 (anthropic) and a2 (openai-codex), then was disconnected.
      const origA1Identity = routerAccountIdentityHash("http://127.0.0.1:8317", "orig-ref-1");
      recordRemovedAccounts(
        ["anthropic:via:cliproxy:a1", "openai-codex:via:cliproxy:a2"],
        "provider-disconnect",
        NOW - 10_000,
        origA1Identity ? { "anthropic:via:cliproxy:a1": origA1Identity } : undefined,
      );

      // New router connects with reset nextAccountNumber=1 and unnamed accounts: must skip a1 and a2.
      const plan = planAdapterAccountNames({
        provider: "cliproxy",
        snapshots: [claudeSnapshot({ ref: "new-ref-1", prefix: undefined })],
        nextNumber: 1,
        storedProfileIds: new Set(["cliproxy:default"]),
      });
      expect(plan.refs).toEqual(["new-ref-1"]);
      expect(plan.preferredPrefixes).toEqual({ "new-ref-1": "a3" });
      expect(plan.nextNumber).toBe(4);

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
      clearRuntimeAuthProfileStoreSnapshots();

      const conn: AdapterConnectionContext = {
        connectionProfileId: "cliproxy:default",
        providerId: "cliproxy",
        baseUrl: "http://127.0.0.1:8317/v1",
      };
      await syncAdapterAccounts({
        provider: "cliproxy",
        agentDir,
        adapter: makeAdapter({
          listAccounts: async () => [claudeSnapshot({ ref: "new-ref-1", prefix: "a3" })],
        }),
        conn,
        now: () => NOW,
      });

      const storeAfterNew = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
      expect(storeAfterNew.profiles["anthropic:via:cliproxy:a3"]).toBeDefined();
      expect(storeAfterNew.profiles["anthropic:via:cliproxy:a1"]).toBeUndefined();

      // Old chat pinned to a1 still stops because a1 was not re-issued.
      const oldChatPin = removedDirectSessionPin(
        { modelOverride: "claude-sonnet-5-5@anthropic:via:cliproxy:a1" },
        (id) => Boolean(storeAfterNew.profiles[id]),
      );
      expect(oldChatPin?.profileId).toBe("anthropic:via:cliproxy:a1");

      // Control: same router comes back with the same named account a1 -> sync stores a1 and clears its removal row, so chat resumes.
      await syncAdapterAccounts({
        provider: "cliproxy",
        agentDir,
        adapter: makeAdapter({
          listAccounts: async () => [
            claudeSnapshot({ ref: "orig-ref-1", prefix: "a1" }),
            claudeSnapshot({ ref: "new-ref-1", prefix: "a3" }),
          ],
        }),
        conn,
        now: () => NOW + 1_000,
      });

      const storeAfterReturn = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
      expect(storeAfterReturn.profiles["anthropic:via:cliproxy:a1"]).toBeDefined();
      const resumedChatPin = removedDirectSessionPin(
        { modelOverride: "claude-sonnet-5-5@anthropic:via:cliproxy:a1" },
        (id) => Boolean(storeAfterReturn.profiles[id]),
      );
      expect(resumedChatPin).toBeUndefined();
    } finally {
      if (prevSingleStore === undefined) {
        delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
      } else {
        process.env.PLAYER_ONE_AUTH_SINGLE_STORE = prevSingleStore;
      }
      recheckAuthSingleStoreEnabled();
    }
  });

  it("matches removed adapter accounts by adapter id on custom router provider rows and honours planned prefixes through the real allocator", async () => {
    recordRemovedAccounts(["anthropic:via:cliproxy:a1"], "provider-disconnect", NOW - 10_000);
    let allocated: Array<{ ref: string; prefix: string }> = [];
    const adapter = makeAdapter({
      listAccounts: async () => {
        const assigned = allocated.find((entry) => entry.ref === "work-ref-1")?.prefix;
        return [claudeSnapshot({ ref: "work-ref-1", prefix: assigned })];
      },
      nameAccounts: async (conn, refs) => {
        allocated = allocateCliProxyOpaquePrefixes(refs, {
          existingPrefixes: conn.existingPrefixes,
          preferredPrefixes: conn.preferredPrefixes,
        });
        return {
          ok: true,
          results: allocated.map((entry) => ({ ...entry, outcome: "named" as const })),
        };
      },
    });
    let savedRecord: ProviderRecord | undefined;
    const customRouterRecord: ProviderRecord = {
      id: "work-router",
      type: "cliproxy",
      baseUrl: "http://127.0.0.1:8317/v1",
      api: "openai-completions",
      enabled: true,
      discovery: true,
      position: 0,
      meta: {
        routerPanel: {
          managementKeyVaultItemId: "item-mgmt-work",
          nextAccountNumber: 1,
          namingConsent: { routerRoot: "http://127.0.0.1:8317", managementKeyVaultItemId: "item-mgmt-work" },
        },
      },
    };

    const naming = await nameAdapterAccounts(
      "work-router",
      { by: "operator", grantConsent: true, skipRefresh: true },
      {
        getProvider: () => savedRecord ?? customRouterRecord,
        saveProvider: (rec) => {
          savedRecord = rec;
        },
        resolveAdapter: () => adapter,
        resolveKey: async () => ({ ok: true, secret: "mgmt-secret", routerRoot: "http://127.0.0.1:8317" }), // secret-scan-ok: test fixture
        storedProfileIds: () => new Set(["work-router:default"]),
        now: () => NOW,
        sleep: async () => {},
      },
    );

    expect(naming.ok).toBe(true);
    expect(allocated).toEqual([{ ref: "work-ref-1", prefix: "a2" }]);
    if (naming.ok) {
      expect(naming.named).toEqual([{ ref: "work-ref-1", prefix: "a2" }]);
    }
  });

  it("keeps planned prefixes out of existingPrefixes so the real allocator skips unrecorded gaps", () => {
    recordRemovedAccounts(
      ["anthropic:via:cliproxy:a4", "openai-codex:via:cliproxy:a5"],
      "provider-disconnect",
      NOW - 10_000,
    );
    const plan = planAdapterAccountNames({
      provider: "cliproxy",
      adapterId: "cliproxy",
      snapshots: [
        claudeSnapshot({ ref: "live-a1", prefix: "a1" }),
        claudeSnapshot({ ref: "gap-new", prefix: undefined }),
      ],
      nextNumber: 1,
      storedProfileIds: new Set(["openai-codex:via:cliproxy:a2"]),
    });

    expect(plan.preferredPrefixes).toEqual({ "gap-new": "a6" });
    expect(plan.existingPrefixes.has("a6")).toBe(false);

    // Passing the plan through the real allocator must honour a6 instead of filling the unrecorded a3 gap.
    const allocated = allocateCliProxyOpaquePrefixes(plan.refs, {
      existingPrefixes: plan.existingPrefixes,
      preferredPrefixes: plan.preferredPrefixes,
    });
    expect(allocated).toEqual([{ ref: "gap-new", prefix: "a6" }]);
  });
});
