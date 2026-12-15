/**
 * T-1215: Newly synced router accounts on multi-pool installs land unrouted until placed
 * (never auto-appended to Default Pool), single-pool installs remain unchanged (D-1207),
 * Add-dialog pool targets hold for router copies, and vanished copies restore by stable
 * identity (via.ref -> accountId -> normalized email, fail-closed on ambiguity).
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
  type AdapterConnectionContext,
  type VirtualAccountAdapter,
  type VirtualAccountSnapshot,
} from "../providers/virtual-account-adapter.js";
import { readMigratedModelRefs } from "../routing/migration-redirects.js";
import {
  clearVanishedRouterCopyPoolsForConnection,
  readAccountAddTarget,
  readPoolMembershipMarker,
  VANISHED_ROUTER_COPY_POOLS_KEY,
  writeAccountAddTarget,
} from "../routing/pool-membership.js";
import {
  DEFAULT_ACCOUNT_POOL_ID,
  readAccountPool,
  readDefaultAccountPool,
  writeAccountPool,
} from "../routing/pools-store.js";
import { closeRoutingStore, openRoutingStoreHandle, setRoutingDbPathForTests } from "../routing/store.js";
import { applyAdapterAccountsToStore, syncAdapterAccounts } from "./adapter-sync.js";
import { buildMigratedModelRefPlan } from "./migrate-saved-choices.js";
import { resolveAuthProfileOrder } from "./order.js";
import { reconcileAccountPoolMembership } from "./pool-members.js";
import { clearRuntimeAuthProfileStoreSnapshots, ensureAuthProfileStore } from "./store.js";
import type { AuthProfileStore } from "./types.js";

const NOW = 1_800_100_000_000;
const KEY_REF = { source: "vault" as const, provider: "player-one", id: "cliproxy-client-key" };

let stateDir = "";
let agentDir = "";
let authPath = "";
const savedEnv: Record<string, string | undefined> = {};

function writeStore(store: AuthProfileStore): void {
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(authPath, JSON.stringify(store), "utf8");
  clearRuntimeAuthProfileStoreSnapshots();
}

function makeConn(connectionProfileId = "cliproxy:default"): AdapterConnectionContext {
  return {
    connectionProfileId,
    providerId: connectionProfileId.split(":")[0] || "cliproxy",
    baseUrl: "http://127.0.0.1:8317/v1",
  };
}

function makeAdapter(snapshots: () => VirtualAccountSnapshot[]): VirtualAccountAdapter {
  return {
    id: "cliproxy",
    listAccounts: async () => snapshots(),
    nameAccounts: async () => ({ ok: true, results: [] }),
    prepareRequest: () => null,
    classifyError: () => ({
      kind: "upstream_error",
      retryable: false,
      reason: "test",
      trace: { connectionProfileId: "cliproxy:default" },
    }),
    fetchAccountUsage: async () => ({ provider: "cliproxy", displayName: "CLIProxyAPI", windows: [] }),
    connectionHealth: () => ({ healthy: true }),
  };
}

function claudeSnap(params: {
  ref: string;
  prefix: string;
  email?: string;
  servedModels?: string[];
}): VirtualAccountSnapshot {
  return {
    provider: "anthropic",
    accountKind: "subscription",
    ref: params.ref,
    prefix: params.prefix,
    servedModels: params.servedModels ?? ["claude-haiku-4-5", "claude-sonnet-4-6"],
    servedKinds: ["chat"],
    display: {
      status: "active",
      ...(params.email ? { email: params.email } : {}),
    },
    label: "CLIProxyAPI",
    observedAt: NOW,
  };
}

function codexSnap(params: {
  ref: string;
  prefix: string;
  email?: string;
  accountId?: string;
}): VirtualAccountSnapshot {
  return {
    provider: "openai-codex",
    accountKind: "subscription",
    ref: params.ref,
    prefix: params.prefix,
    servedModels: ["gpt-5.3-codex"],
    servedKinds: ["chat"],
    display: {
      status: "active",
      ...(params.email ? { email: params.email } : {}),
      ...(params.accountId ? { accountId: params.accountId } : {}),
    },
    label: "CLIProxyAPI",
    observedAt: NOW,
  };
}

function antigravitySnap(params: { ref: string; prefix: string; email?: string }): VirtualAccountSnapshot {
  return {
    provider: "google-antigravity",
    accountKind: "subscription",
    ref: params.ref,
    prefix: params.prefix,
    servedModels: ["gemini-3-pro"],
    servedKinds: ["chat"],
    display: {
      status: "active",
      ...(params.email ? { email: params.email } : {}),
    },
    label: "CLIProxyAPI",
    observedAt: NOW,
  };
}

function writeHarnessPoolValue(harness: string, value: unknown): void {
  const handle = openRoutingStoreHandle();
  handle?.db
    .prepare(
      `INSERT INTO routing_settings (key, value_json) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
    )
    .run(`harnessPool:${harness}`, JSON.stringify(value));
  handle?.bump();
}

function readHarnessPoolValue(harness: string): unknown {
  const handle = openRoutingStoreHandle();
  const row = handle?.stmt(`SELECT value_json FROM routing_settings WHERE key = ?`).get(`harnessPool:${harness}`) as
    | { value_json: string }
    | undefined;
  return row ? JSON.parse(row.value_json) : undefined;
}

function readVanishedMap(): Record<string, unknown> {
  const handle = openRoutingStoreHandle();
  const row = handle
    ?.stmt(`SELECT value_json FROM routing_settings WHERE key = ?`)
    .get(VANISHED_ROUTER_COPY_POOLS_KEY) as { value_json: string } | undefined;
  return row ? (JSON.parse(row.value_json) as Record<string, unknown>) : {};
}

function seedMultiPoolInstall(options?: { defaultOrder?: string[]; g1Order?: string[] }): void {
  writeAccountPool({
    id: DEFAULT_ACCOUNT_POOL_ID,
    name: "Default Pool",
    isDefault: true,
    accountOrder: options?.defaultOrder ?? ["anthropic:direct-1p"],
    strategy: { kind: "inherit" },
  });
  writeAccountPool({
    id: "g1",
    name: "G1",
    isDefault: false,
    accountOrder: options?.g1Order ?? ["anthropic:direct-g1"],
    strategy: { kind: "inherit" },
  });
  // Set the one-time seed marker (#1184) so tests exercise the real post-seed placement branch.
  reconcileAccountPoolMembership({ stateDir });
  expect(readPoolMembershipMarker()).toBeDefined();
}

function baseStore(extraProfiles: AuthProfileStore["profiles"] = {}): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF },
      "anthropic:direct-1p": { type: "api_key", provider: "anthropic", keyRef: KEY_REF },
      "anthropic:direct-g1": { type: "api_key", provider: "anthropic", keyRef: KEY_REF },
      ...extraProfiles,
    },
  };
}

/** Write `store`, seed the one-time marker with `cliproxy:default` recognized as a router connection (real install shape). */
function setupPoolsAndMarker(params: { store: AuthProfileStore; defaultOrder: string[]; g1Order?: string[] }): {
  defaultBefore: string[];
} {
  writeStore(params.store);
  writeAccountPool({
    id: DEFAULT_ACCOUNT_POOL_ID,
    name: "Default Pool",
    isDefault: true,
    accountOrder: params.defaultOrder,
    strategy: { kind: "inherit" },
  });
  if (params.g1Order !== undefined) {
    writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: params.g1Order,
      strategy: { kind: "inherit" },
    });
  }
  reconcileAccountPoolMembership({ stateDir });
  expect(readPoolMembershipMarker()).toBeDefined();
  return { defaultBefore: readDefaultAccountPool()?.accountOrder ?? [] };
}

beforeEach(() => {
  for (const k of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_AUTH_SINGLE_STORE", "PLAYER_ONE_AGENT_DIR"]) {
    savedEnv[k] = process.env[k];
  }
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "t1215-router-placement-"));
  agentDir = path.join(stateDir, "agents", "default", "agent");
  authPath = path.join(agentDir, "auth-profiles.json");
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
  process.env.PLAYER_ONE_AGENT_DIR = agentDir;
  closeRoutingStore();
  closePlayerOneDb();
  setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
  setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
  clearRuntimeAuthProfileStoreSnapshots();
  clearVirtualAccountAdaptersForTests();
  registerVirtualAccountAdapter(makeAdapter(() => []));
});

afterEach(() => {
  clearVirtualAccountAdaptersForTests();
  clearRuntimeAuthProfileStoreSnapshots();
  closeRoutingStore();
  closePlayerOneDb();
  setRoutingDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = v;
    }
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("T-1215: multi-pool unrouted rule, watcher safety, and single-pool parity", () => {
  it("Cause 1 + 250ms watcher: newly synced router copy on a multi-pool install lands unrouted and stays unroutable everywhere", async () => {
    const { defaultBefore } = setupPoolsAndMarker({
      store: baseStore(),
      defaultOrder: ["anthropic:direct-1p"],
      g1Order: ["anthropic:direct-g1"],
    });

    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: makeAdapter(() => [claudeSnap({ ref: "ref-new-a9", prefix: "a9", email: "local-d1@example.com" })]),
      conn: makeConn(),
      now: () => NOW + 1000,
    });

    const newId = "anthropic:via:cliproxy:a9";
    expect(readDefaultAccountPool()?.accountOrder).toEqual(defaultBefore);
    expect(readAccountPool("g1")?.accountOrder).toEqual(["anthropic:direct-g1"]);

    // Simulate the 250 ms auth-store watcher calling reconcileAccountPoolMembership right after sync.
    const reconciled = reconcileAccountPoolMembership({ stateDir });
    expect(reconciled.placed).toEqual([]);
    expect(readDefaultAccountPool()?.accountOrder).toEqual(defaultBefore);
    expect(readAccountPool("g1")?.accountOrder).toEqual(["anthropic:direct-g1"]);

    // Unrouted account is never selected for Default or G1 routing, while a pooled copy on the same router IS.
    const liveStore = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
    expect(liveStore.profiles[newId]).toBeDefined();
    liveStore.accountPlace = { ...liveStore.accountPlace, [newId]: "routable" };
    // Sanity: the unrouted copy itself is eligible if placed in a pool, proving the assertions below are non-vacuous.
    expect(
      resolveAuthProfileOrder({
        store: liveStore,
        provider: "anthropic",
        poolId: DEFAULT_ACCOUNT_POOL_ID,
        listed: [newId],
        routableFor: "chat",
      }),
    ).toEqual([newId]);
    expect(
      resolveAuthProfileOrder({
        store: liveStore,
        provider: "anthropic",
        poolId: DEFAULT_ACCOUNT_POOL_ID,
        routableFor: "chat",
      }),
    ).not.toContain(newId);
    expect(
      resolveAuthProfileOrder({
        store: liveStore,
        provider: "anthropic",
        poolId: "g1",
        routableFor: "chat",
      }),
    ).not.toContain(newId);
  });

  it("Single-pool unchanged (D-1207): newly synced router copy appends to Default Pool when only Default Pool exists", async () => {
    const soloStore: AuthProfileStore = {
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF },
        "anthropic:direct-1p": { type: "api_key", provider: "anthropic", keyRef: KEY_REF },
      },
    };
    const { defaultBefore } = setupPoolsAndMarker({
      store: soloStore,
      defaultOrder: ["anthropic:direct-1p"],
    });

    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: makeAdapter(() => [claudeSnap({ ref: "ref-solo-a9", prefix: "a9", email: "solo@example.com" })]),
      conn: makeConn(),
      now: () => NOW + 1000,
    });

    expect(readDefaultAccountPool()?.accountOrder).toEqual([...defaultBefore, "anthropic:via:cliproxy:a9"]);
  });

  it("P1-1(b): unpooled router copy is excluded from Default/G1 unpinned routing and from migrated_model_refs written on sync", async () => {
    const store = baseStore();
    applyAdapterAccountsToStore(store, {
      adapterId: "cliproxy",
      provider: "cliproxy",
      connectionProfileId: "cliproxy:default",
      snapshots: [claudeSnap({ ref: "ref-a9", prefix: "a9", email: "one-p@example.com" })],
      now: NOW,
    });
    writeStore(store);
    setupPoolsAndMarker({
      store,
      defaultOrder: ["anthropic:direct-1p", "anthropic:via:cliproxy:a9"],
      g1Order: ["anthropic:direct-g1"],
    });

    // New Local account a10 syncs on the same router, serving both shared models and an exclusive model.
    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: makeAdapter(() => [
        claudeSnap({ ref: "ref-a9", prefix: "a9", email: "one-p@example.com" }),
        claudeSnap({
          ref: "ref-a10",
          prefix: "a10",
          email: "local-d1@example.com",
          servedModels: ["claude-haiku-4-5", "claude-sonnet-4-6", "claude-opus-exclusive"],
        }),
      ]),
      conn: makeConn(),
      now: () => NOW + 1000,
    });

    const a9 = "anthropic:via:cliproxy:a9";
    const a10 = "anthropic:via:cliproxy:a10";
    const liveStore = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
    expect(liveStore.profiles[a10]).toBeDefined();
    expect(readDefaultAccountPool()?.accountOrder).not.toContain(a10);
    expect(readAccountPool("g1")?.accountOrder).not.toContain(a10);

    // Non-vacuous routing check: pooled a9 IS routable in Default while unplaced a10 is NOT (even when marked routable).
    const routableStore: AuthProfileStore = {
      ...liveStore,
      accountPlace: {
        ...liveStore.accountPlace,
        [a9]: "routable",
        [a10]: "routable",
      },
    };
    const defaultOrder = resolveAuthProfileOrder({
      store: routableStore,
      provider: "anthropic",
      modelId: "claude-sonnet-4-6",
      poolId: DEFAULT_ACCOUNT_POOL_ID,
      routableFor: "chat",
      now: NOW + 2000,
    });
    expect(defaultOrder).toContain(a9);
    expect(defaultOrder).not.toContain(a10);

    // Migrated model refs written on sync never point to unplaced a10, even for a model only a10 serves.
    const migratedRefs = readMigratedModelRefs();
    expect(migratedRefs.get("cliproxy/claude-opus-exclusive")).toBeUndefined();
    for (const target of migratedRefs.values()) {
      expect(target).not.toContain(a10);
    }

    const plan = buildMigratedModelRefPlan({
      store: liveStore,
      defaultPoolAccountOrder: readDefaultAccountPool()?.accountOrder,
      pooledProfileIds: new Set([
        ...(readDefaultAccountPool()?.accountOrder ?? []),
        ...(readAccountPool("g1")?.accountOrder ?? []),
      ]),
      now: NOW + 2000,
    });
    expect(plan.singleRefs["cliproxy/claude-opus-exclusive"]).toBeUndefined();
    expect(plan.chainRefs["cliproxy/claude-sonnet-4-6"]).not.toContain(`anthropic/claude-sonnet-4-6@${a10}`);
  });
});

describe("T-1215: Cause 2 — Add-dialog pool target holds for router cards without stealing direct targets", () => {
  it("P1-2: router copy never steals a direct upstream-provider Add target (claude-code); direct sign-in still lands in G1", async () => {
    const { defaultBefore } = setupPoolsAndMarker({
      store: baseStore(),
      defaultOrder: ["anthropic:direct-1p"],
      g1Order: ["anthropic:direct-g1"],
    });
    // Operator opens G1 and starts a direct Claude sign-in (Add target { g1, anthropic }).
    writeAccountAddTarget("g1", NOW, "claude-code");

    // Within 15 min, a Claude account is signed into the shared CLIProxyAPI router and syncs.
    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: makeAdapter(() => [claudeSnap({ ref: "ref-1p-a9", prefix: "a9", email: "one-p@example.com" })]),
      conn: makeConn(),
      now: () => NOW + 1000,
    });

    // Router copy stays unrouted and leaves G1's direct target intact.
    expect(readAccountPool("g1")?.accountOrder).toEqual(["anthropic:direct-g1"]);
    expect(readDefaultAccountPool()?.accountOrder).toEqual(defaultBefore);
    expect(readAccountAddTarget(NOW + 2000)?.poolId).toBe("g1");
    expect(readAccountAddTarget(NOW + 2000)?.providerId).toBe("anthropic");

    // Now the direct Claude sign-in finishes and reconciles: it takes G1, not Default.
    const afterSyncStore = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
    afterSyncStore.profiles["anthropic:direct-g1-new"] = {
      type: "api_key",
      provider: "anthropic",
      keyRef: KEY_REF,
    };
    writeStore(afterSyncStore);
    const reconciled = reconcileAccountPoolMembership({ stateDir });
    expect(reconciled.placed).toEqual([{ id: "anthropic:direct-g1-new", poolId: "g1" }]);
    expect(readAccountPool("g1")?.accountOrder).toEqual(["anthropic:direct-g1", "anthropic:direct-g1-new"]);
    expect(readDefaultAccountPool()?.accountOrder).toEqual(defaultBefore);
    expect(readAccountAddTarget(NOW + 4000)).toBeUndefined();
  });

  it("P1-2: router copy never steals an untargeted (custom-endpoint) Add target", async () => {
    const { defaultBefore } = setupPoolsAndMarker({
      store: baseStore(),
      defaultOrder: ["anthropic:direct-1p"],
      g1Order: ["anthropic:direct-g1"],
    });
    writeAccountAddTarget("g1", NOW);

    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: makeAdapter(() => [claudeSnap({ ref: "ref-1p-a9", prefix: "a9", email: "one-p@example.com" })]),
      conn: makeConn(),
      now: () => NOW + 1000,
    });

    expect(readAccountPool("g1")?.accountOrder).toEqual(["anthropic:direct-g1"]);
    expect(readDefaultAccountPool()?.accountOrder).toEqual(defaultBefore);
    expect(readAccountAddTarget(NOW + 2000)?.poolId).toBe("g1");
  });

  it("places all newly synced router copies into G1 in one pass when Add target names the router (cliproxy)", async () => {
    const { defaultBefore } = setupPoolsAndMarker({
      store: baseStore(),
      defaultOrder: ["anthropic:direct-1p"],
      g1Order: ["anthropic:direct-g1"],
    });
    writeAccountAddTarget("g1", NOW, "cliproxy");

    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: makeAdapter(() => [
        claudeSnap({ ref: "ref-g1-a1", prefix: "a1", email: "local-d1@example.com" }),
        codexSnap({ ref: "ref-g1-a2", prefix: "a2", email: "local-d2@example.com", accountId: "ws-g1" }),
      ]),
      conn: makeConn(),
      now: () => NOW + 1000,
    });

    expect(readAccountPool("g1")?.accountOrder).toEqual([
      "anthropic:direct-g1",
      "anthropic:via:cliproxy:a1",
      "openai-codex:via:cliproxy:a2",
    ]);
    expect(readDefaultAccountPool()?.accountOrder).toEqual(defaultBefore);
    expect(readAccountAddTarget(NOW + 2000)).toBeUndefined();
  });
});

describe("T-1215: Cause 3 — vanished router copy restore by stable identity (fail-closed on ambiguity)", () => {
  it("restores a re-signed-in Claude copy to G1 and harnessPool by email when via.ref and prefix both change", async () => {
    const store = baseStore();
    applyAdapterAccountsToStore(store, {
      adapterId: "cliproxy",
      provider: "cliproxy",
      connectionProfileId: "cliproxy:default",
      snapshots: [claudeSnap({ ref: "ref-old-1111", prefix: "a1", email: "local-d1@example.com" })],
      now: NOW,
    });
    writeStore(store);
    seedMultiPoolInstall({
      defaultOrder: ["anthropic:direct-1p"],
      g1Order: ["anthropic:direct-g1", "anthropic:via:cliproxy:a1"],
    });
    writeHarnessPoolValue("claude", {
      accounts: [
        { profileId: "anthropic:direct-g1", source: "direct" },
        { profileId: "anthropic:via:cliproxy:a1", source: "router" },
      ],
      out: [],
    });

    // Pass 1: old auth file deleted in CLIProxyAPI.
    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: makeAdapter(() => []),
      conn: makeConn(),
      now: () => NOW + 1000,
    });
    expect(readAccountPool("g1")?.accountOrder).toEqual(["anthropic:direct-g1"]);

    // Pass 2: fresh re-sign-in gets a brand-new via.ref and prefix a9, same email.
    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: makeAdapter(() => [claudeSnap({ ref: "ref-fresh-9999", prefix: "a9", email: "LOCAL-D1@EXAMPLE.COM" })]),
      conn: makeConn(),
      now: () => NOW + 2000,
    });

    expect(readAccountPool("g1")?.accountOrder).toEqual(["anthropic:direct-g1", "anthropic:via:cliproxy:a9"]);
    expect(readDefaultAccountPool()?.accountOrder).toEqual(["anthropic:direct-1p"]);
    expect(readHarnessPoolValue("claude")).toEqual({
      accounts: [
        { profileId: "anthropic:direct-g1", source: "direct" },
        { profileId: "anthropic:via:cliproxy:a9", source: "router" },
      ],
      out: [],
    });
    // Both the matched email key and its stale ref-old-1111 sibling are cleaned up.
    expect(readVanishedMap()).toEqual({});
  });

  it("restores a same-sync delete + re-sign-in (old ref removed and new ref added in the same sync pass)", async () => {
    const store = baseStore();
    applyAdapterAccountsToStore(store, {
      adapterId: "cliproxy",
      provider: "cliproxy",
      connectionProfileId: "cliproxy:default",
      snapshots: [claudeSnap({ ref: "ref-before", prefix: "a1", email: "local-d2@example.com" })],
      now: NOW,
    });
    writeStore(store);
    seedMultiPoolInstall({
      defaultOrder: ["anthropic:direct-1p"],
      g1Order: ["anthropic:via:cliproxy:a1", "anthropic:direct-g1"],
    });

    // Single sync pass sees ref-before gone and ref-after added under a2.
    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: makeAdapter(() => [claudeSnap({ ref: "ref-after", prefix: "a2", email: "local-d2@example.com" })]),
      conn: makeConn(),
      now: () => NOW + 1000,
    });

    expect(readAccountPool("g1")?.accountOrder).toEqual(["anthropic:via:cliproxy:a2", "anthropic:direct-g1"]);
    expect(readDefaultAccountPool()?.accountOrder).toEqual(["anthropic:direct-1p"]);
  });

  it("restores Codex workspaces sharing one email to their separate pools by accountId (Tier 2)", async () => {
    const store = baseStore();
    applyAdapterAccountsToStore(store, {
      adapterId: "cliproxy",
      provider: "cliproxy",
      connectionProfileId: "cliproxy:default",
      snapshots: [
        codexSnap({ ref: "ref-codex-1p", prefix: "a1", email: "team@example.com", accountId: "acct-ws-1p" }),
        codexSnap({ ref: "ref-codex-g1", prefix: "a2", email: "team@example.com", accountId: "acct-ws-g1" }),
      ],
      now: NOW,
    });
    writeStore(store);
    seedMultiPoolInstall({
      defaultOrder: ["anthropic:direct-1p", "openai-codex:via:cliproxy:a1"],
      g1Order: ["anthropic:direct-g1", "openai-codex:via:cliproxy:a2"],
    });

    // Both vanish.
    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: makeAdapter(() => []),
      conn: makeConn(),
      now: () => NOW + 1000,
    });

    // G1 workspace re-signs in with a new via.ref and prefix a8; brand-new third workspace acct-ws-new also appears.
    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: makeAdapter(() => [
        codexSnap({ ref: "ref-codex-g1-new", prefix: "a8", email: "team@example.com", accountId: "acct-ws-g1" }),
        codexSnap({ ref: "ref-codex-brand-new", prefix: "a9", email: "team@example.com", accountId: "acct-ws-new" }),
      ]),
      conn: makeConn(),
      now: () => NOW + 2000,
    });

    expect(readAccountPool("g1")?.accountOrder).toEqual(["anthropic:direct-g1", "openai-codex:via:cliproxy:a8"]);
    expect(readDefaultAccountPool()?.accountOrder).toEqual(["anthropic:direct-1p"]);
    // Unknown workspace acct-ws-new fails closed to unrouted.
    expect(readAccountPool("g1")?.accountOrder).not.toContain("openai-codex:via:cliproxy:a9");
    expect(readDefaultAccountPool()?.accountOrder).not.toContain("openai-codex:via:cliproxy:a9");
  });

  it("never cross-restores across different upstream providers sharing one email", async () => {
    const store = baseStore();
    applyAdapterAccountsToStore(store, {
      adapterId: "cliproxy",
      provider: "cliproxy",
      connectionProfileId: "cliproxy:default",
      snapshots: [claudeSnap({ ref: "ref-claude-g1", prefix: "a1", email: "shared@example.com" })],
      now: NOW,
    });
    writeStore(store);
    seedMultiPoolInstall({
      defaultOrder: ["anthropic:direct-1p"],
      g1Order: ["anthropic:direct-g1", "anthropic:via:cliproxy:a1"],
    });

    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: makeAdapter(() => []),
      conn: makeConn(),
      now: () => NOW + 1000,
    });

    // Antigravity account with the same email must NOT inherit Claude's G1 pool.
    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: makeAdapter(() => [antigravitySnap({ ref: "ref-ag-1", prefix: "a4", email: "shared@example.com" })]),
      conn: makeConn(),
      now: () => NOW + 2000,
    });

    expect(readAccountPool("g1")?.accountOrder).toEqual(["anthropic:direct-g1"]);
    expect(readDefaultAccountPool()?.accountOrder).toEqual(["anthropic:direct-1p"]);
  });

  it("fails closed to unrouted when two vanished Claude copies share an email across incompatible pools", async () => {
    const store = baseStore();
    applyAdapterAccountsToStore(store, {
      adapterId: "cliproxy",
      provider: "cliproxy",
      connectionProfileId: "cliproxy:default",
      snapshots: [
        claudeSnap({ ref: "ref-org-1p", prefix: "a1", email: "multi-org@example.com" }),
        claudeSnap({ ref: "ref-org-g1", prefix: "a2", email: "multi-org@example.com" }),
      ],
      now: NOW,
    });
    writeStore(store);
    seedMultiPoolInstall({
      defaultOrder: ["anthropic:direct-1p", "anthropic:via:cliproxy:a1"],
      g1Order: ["anthropic:direct-g1", "anthropic:via:cliproxy:a2"],
    });

    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: makeAdapter(() => []),
      conn: makeConn(),
      now: () => NOW + 1000,
    });

    // Re-sign-in with a new via.ref cannot tell which org's pool it belongs to -> must stay unrouted.
    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: makeAdapter(() => [
        claudeSnap({ ref: "ref-org-unknown", prefix: "a9", email: "multi-org@example.com" }),
      ]),
      conn: makeConn(),
      now: () => NOW + 2000,
    });

    expect(readDefaultAccountPool()?.accountOrder).toEqual(["anthropic:direct-1p"]);
    expect(readAccountPool("g1")?.accountOrder).toEqual(["anthropic:direct-g1"]);
  });

  it("fails closed to unrouted when a live sibling already shares the same (connection, provider, email)", async () => {
    const store = baseStore();
    applyAdapterAccountsToStore(store, {
      adapterId: "cliproxy",
      provider: "cliproxy",
      connectionProfileId: "cliproxy:default",
      snapshots: [
        claudeSnap({ ref: "ref-live-1p", prefix: "a1", email: "twin@example.com" }),
        claudeSnap({ ref: "ref-vanish-g1", prefix: "a2", email: "twin@example.com" }),
      ],
      now: NOW,
    });
    writeStore(store);
    seedMultiPoolInstall({
      defaultOrder: ["anthropic:direct-1p", "anthropic:via:cliproxy:a1"],
      g1Order: ["anthropic:direct-g1", "anthropic:via:cliproxy:a2"],
    });

    // Only a2 vanishes while a1 stays live with the same email.
    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: makeAdapter(() => [claudeSnap({ ref: "ref-live-1p", prefix: "a1", email: "twin@example.com" })]),
      conn: makeConn(),
      now: () => NOW + 1000,
    });

    // A new ref with twin@example.com arrives while ref-live-1p is live -> email count > 1 -> fails closed to unrouted.
    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: makeAdapter(() => [
        claudeSnap({ ref: "ref-live-1p", prefix: "a1", email: "twin@example.com" }),
        claudeSnap({ ref: "ref-returned-new", prefix: "a9", email: "twin@example.com" }),
      ]),
      conn: makeConn(),
      now: () => NOW + 2000,
    });

    expect(readDefaultAccountPool()?.accountOrder).toEqual(["anthropic:direct-1p", "anthropic:via:cliproxy:a1"]);
    expect(readAccountPool("g1")?.accountOrder).toEqual(["anthropic:direct-g1"]);
  });

  it("remains backwards-compatible with legacy via.ref-only vanished records and clears all tiers on router disconnect", async () => {
    writeStore(baseStore());
    seedMultiPoolInstall();

    // Seed a legacy pre-T-1215 record (no identity field) alongside a 3-tier record on another connection.
    const handle = openRoutingStoreHandle();
    handle?.db
      .prepare(
        `INSERT INTO routing_settings (key, value_json) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
      )
      .run(
        VANISHED_ROUTER_COPY_POOLS_KEY,
        JSON.stringify({
          "cliproxy:default\u0000legacy-ref-1": {
            pools: [{ poolId: "g1", index: 0 }],
            harnessPools: [],
            savedAt: NOW - 5000,
          },
          "cliproxy:other\u0000other-ref": {
            pools: [{ poolId: "g1", index: 0 }],
            harnessPools: [],
            savedAt: NOW - 5000,
          },
          "acct\u0000cliproxy:default\u0000openai-codex\u0000acct-old": {
            pools: [{ poolId: "g1", index: 0 }],
            harnessPools: [],
            savedAt: NOW - 5000,
          },
          "email\u0000cliproxy:default\u0000anthropic\u0000old@example.com": {
            pools: [{ poolId: "g1", index: 0 }],
            harnessPools: [],
            savedAt: NOW - 5000,
          },
        }),
      );
    handle?.bump();

    // Legacy via.ref-only record restores cleanly.
    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: makeAdapter(() => [claudeSnap({ ref: "legacy-ref-1", prefix: "a5", email: "legacy@example.com" })]),
      conn: makeConn(),
      now: () => NOW + 1000,
    });
    expect(readAccountPool("g1")?.accountOrder).toEqual(["anthropic:via:cliproxy:a5", "anthropic:direct-g1"]);

    // Disconnecting cliproxy:default drops every tier for cliproxy:default while keeping cliproxy:other.
    clearVanishedRouterCopyPoolsForConnection("cliproxy:default");
    expect(Object.keys(readVanishedMap())).toEqual(["cliproxy:other\u0000other-ref"]);
  });
});
