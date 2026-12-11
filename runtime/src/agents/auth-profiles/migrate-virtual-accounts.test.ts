import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { accountServesOnPlan } from "../account-plan-cost.js";
import {
  clearAdapterSnapshotsForTests,
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
  setAdapterSnapshots,
  type VirtualAccountAdapter,
  type VirtualAccountSnapshot,
} from "../providers/virtual-account-adapter.js";
import {
  clearVirtualAccountMigrationMarkerForTests,
  lookupMigratedModelRef,
  lookupMigratedProfile,
  readVirtualAccountMigrationMarker,
} from "../routing/migration-redirects.js";
import { readDefaultAccountPool } from "../routing/pools-store.js";
import {
  closeRoutingStore,
  openRoutingStoreHandle,
  readRoutingTable,
  setRoutingDbPathForTests,
  writeRoutingTable,
} from "../routing/store.js";
import { syncAdapterAccounts } from "./adapter-sync.js";
import {
  applyVirtualAccountMigrationToStore,
  buildUnambiguousMigratedModelRefs,
  migrateVirtualAccountsIfNeeded,
  resetVirtualAccountMigrationForTests,
} from "./migrate-virtual-accounts.js";
import { accountOwnerBillingSetting, resolveStoredProfileOwnerBilling } from "./owner-billing-read.js";
import { accountKindOfStoredProfile, readAccountPlace, storedProfileCanBill } from "./routability.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "./store.js";
import type { AuthProfileStore, VirtualAccountCredential } from "./types.js";

const KEY_REF = { source: "vault" as const, provider: "player-one" as const, id: "item-cliproxy-client" };
const NOW = Date.parse("2026-12-04T02:15:00Z");
const NOW_ISO = "2026-12-04T02:15:00.000Z";

function legacyDerived(prefix: string, ref?: string, extraMeta?: Record<string, string>) {
  return {
    type: "api_key" as const,
    provider: "cliproxy",
    keyRef: { ...KEY_REF },
    metadata: {
      routerDerivedFrom: "cliproxy:default",
      routerPrefix: prefix,
      ...(ref ? { routerRef: ref } : {}),
      ...extraMeta,
    },
  };
}

const VERIFIED_SNAPSHOTS: VirtualAccountSnapshot[] = [
  {
    provider: "anthropic",
    accountKind: "subscription",
    ref: "ref-a1",
    prefix: "a1",
    servedModels: ["claude-sonnet-5-5", "claude-opus-5-5"],
    servedKinds: ["chat", "image-description", "pdf-reading"],
    display: { email: "claude1@example.com", plan: "max", status: "active" },
    label: "CLIProxyAPI",
    observedAt: NOW,
  },
  {
    provider: "anthropic",
    accountKind: "subscription",
    ref: "ref-a2",
    prefix: "a2",
    servedModels: ["claude-sonnet-5-5"],
    servedKinds: ["chat", "image-description", "pdf-reading"],
    display: { email: "claude2@example.com", plan: "pro", status: "active" },
    label: "CLIProxyAPI",
    observedAt: NOW,
  },
  {
    provider: "openai-codex",
    accountKind: "subscription",
    ref: "ref-a6",
    prefix: "a6",
    servedModels: ["gpt-6.2-sol", "gpt-image-2"],
    servedKinds: ["chat", "image-description", "pdf-reading", "image-generation"],
    display: { email: "codex@example.com", plan: "plus", status: "active" },
    label: "CLIProxyAPI",
    observedAt: NOW,
  },
  {
    provider: "openai",
    accountKind: "api",
    ref: "ref-a7",
    prefix: "a7",
    servedModels: ["gpt-5"],
    servedKinds: ["chat", "judgement", "image-description", "pdf-reading", "image-generation", "embedding"],
    display: { status: "active" },
    label: "CLIProxyAPI",
    observedAt: NOW,
  },
  {
    provider: "google-antigravity",
    accountKind: "subscription",
    ref: "ref-a8",
    prefix: "a8",
    servedModels: ["gemini-4-neon", "claude-sonnet-5-5"],
    servedKinds: ["chat", "image-description", "pdf-reading"],
    wireModelIds: { "gemini-4-neon": "gemini-4-neon-xhigh" },
    display: { email: "ag@example.com", status: "active" },
    label: "CLIProxyAPI",
    observedAt: NOW,
  },
];

describe("migrate-virtual-accounts: atomic customer-install migration & billing invariants", () => {
  let tmpDir: string;
  let agentDir: string;
  let authPath: string;
  let routingDbPath: string;
  let prevSingleStore: string | undefined;

  const stubCliProxyAdapter: VirtualAccountAdapter = {
    id: "cliproxy",
    listAccounts: async () => [],
    nameAccounts: async () => ({ ok: true, results: [] }),
    prepareRequest: () => null,
    fetchAccountUsage: async () => ({ provider: "cliproxy", displayName: "CLIProxyAPI", windows: [] }),
    classifyError: () => ({
      kind: "upstream_error",
      retryable: false,
      reason: "test",
      trace: { connectionProfileId: "cliproxy:default", status: 500 },
    }),
    connectionHealth: () => ({ healthy: true }),
  };

  beforeEach(() => {
    registerVirtualAccountAdapter(stubCliProxyAdapter);
    prevSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p2-1-migrate-"));
    agentDir = path.join(tmpDir, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    authPath = path.join(agentDir, "auth-profiles.json");
    routingDbPath = path.join(tmpDir, "routing.db");
    setRoutingDbPathForTests(routingDbPath);
  });

  afterEach(() => {
    clearVirtualAccountAdaptersForTests();
    clearAdapterSnapshotsForTests();
    clearRuntimeAuthProfileStoreSnapshots();
    clearVirtualAccountMigrationMarkerForTests();
    resetVirtualAccountMigrationForTests();
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    if (prevSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = prevSingleStore;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const writeStore = (store: AuthProfileStore) => {
    fs.writeFileSync(authPath, JSON.stringify(store), "utf8");
    clearRuntimeAuthProfileStoreSnapshots();
  };

  const readStore = () => JSON.parse(fs.readFileSync(authPath, "utf8")) as AuthProfileStore;

  it("migrates legacy profiles atomically, carries forward all operator state, seeds Default Pool, rewrites routing.db, populates redirect tables, and is idempotent", async () => {
    writeStore({
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF },
        "cliproxy:a1": legacyDerived("a1", "ref-a1", { displayName: "Primary Claude" }),
        "cliproxy:a6": legacyDerived("a6", "ref-a6", { displayName: "My Codex" }),
        "cliproxy:a8": legacyDerived("a8", "ref-a8"),
        "anthropic:direct": { type: "oauth", provider: "anthropic", expires: NOW + 86_400_000 },
      },
      order: {
        cliproxy: ["cliproxy:a6", "cliproxy:a1", "cliproxy:a8", "cliproxy:default"],
        anthropic: ["anthropic:direct"],
      },
      ownerBilling: {
        "cliproxy:default": { default: { mode: "flat_rate", at: NOW_ISO, by: "operator" } },
      },
      accountPlace: {
        "cliproxy:default": "routable",
        "cliproxy:a1": "routable",
        "cliproxy:a6": "routable",
        "cliproxy:a8": "routable",
        "anthropic:direct": "routable",
      },
      accountKindPlaces: {
        "cliproxy:a6": {
          places: { "image-description": "routable", "pdf-reading": "routable", "image-generation": "routable" },
        },
      },
      accountYesSince: NOW - 100_000,
      accountYes: {
        "cliproxy:a1": { chat: { at: NOW - 50_000, by: "operator", via: "page", phrase: "in_your_plan" } },
        "cliproxy:a6": {
          chat: { at: NOW - 50_000, by: "operator", via: "page", phrase: "in_your_plan" },
          "image-generation": { at: NOW - 50_000, by: "operator", via: "page", phrase: "in_your_plan" },
        },
        "cliproxy:a8": { chat: { at: NOW - 50_000, by: "operator", via: "page", phrase: "in_your_plan" } },
      },
      agentUse: {
        "cliproxy:a1": { allowed: true, at: NOW_ISO, by: "operator" },
      },
      operatorDisabled: {
        "cliproxy:a8": { setAt: NOW - 5_000 },
      },
      usageStats: {
        "cliproxy:a1": { lastUsed: NOW - 3_000, errorCount: 1 },
      },
    });

    // Seed routing.db with providerOrder, routing_rules, routing_lists, and harnessPool:*.
    writeRoutingTable({
      providerOrder: ["cliproxy", "anthropic"],
      default: { models: ["cliproxy/gemini-4-neon-xhigh", "cliproxy/claude-sonnet-5-5"] },
      lists: {
        main: { label: "Main", models: ["cliproxy/gemini-4-neon-xhigh", "cliproxy/gpt-6.2-sol"] },
      },
      rules: [
        {
          id: "r1",
          enabled: true,
          when: [{ provider: "agent", value: "coder" }],
          use: { models: ["cliproxy/gemini-4-neon-xhigh", "cliproxy/a1/claude-sonnet-5-5"] },
        },
      ],
    });
    const handle = openRoutingStoreHandle()!;
    handle.db.prepare(`INSERT INTO routing_settings (key, value_json) VALUES (?, ?)`).run(
      "harnessPool:claude",
      JSON.stringify({
        accounts: [{ profileId: "cliproxy:a1" }, { profileId: "anthropic:direct" }],
        out: ["cliproxy:a8"],
      }),
    );

    const res = await migrateVirtualAccountsIfNeeded({
      agentDir,
      snapshotsByConnection: { "cliproxy:default": VERIFIED_SNAPSHOTS },
      skipLiveRead: true,
      now: () => NOW,
    });

    expect(res.status).toBe("migrated");
    expect(res.migratedCount).toBe(3);
    expect(res.migratedProfiles).toEqual({
      "cliproxy:a1": "anthropic:via:cliproxy:a1",
      "cliproxy:a6": "openai-codex:via:cliproxy:a6",
      "cliproxy:a8": "google-antigravity:via:cliproxy:a8",
    });

    // Unambiguous model refs canonicalize 1:1 with payer-pinned `@<viaProfileId>`,
    // and multi-upstream pooled refs (claude-sonnet-5-5 served by anthropic a1 + google-antigravity a8)
    // map single-ref slots to the first routable synced via-account in Default Pool order (a1 -> anthropic).
    expect(res.migratedModelRefs["cliproxy/gemini-4-neon-xhigh"]).toBe(
      "google-antigravity/gemini-4-neon@google-antigravity:via:cliproxy:a8",
    );
    expect(res.migratedModelRefs["cliproxy/gpt-6.2-sol"]).toBe("openai-codex/gpt-6.2-sol@openai-codex:via:cliproxy:a6");
    expect(res.migratedModelRefs["cliproxy/a1/claude-sonnet-5-5"]).toBe(
      "anthropic/claude-sonnet-5-5@anthropic:via:cliproxy:a1",
    );
    expect(res.migratedModelRefs["cliproxy/claude-sonnet-5-5"]).toBe(
      "anthropic/claude-sonnet-5-5@anthropic:via:cliproxy:a1",
    );

    // Verify auth-profiles.json state carried forward.
    const store = readStore();
    expect(store.profiles["cliproxy:a1"]).toBeUndefined();
    expect(store.profiles["cliproxy:a6"]).toBeUndefined();
    expect(store.profiles["cliproxy:a8"]).toBeUndefined();

    const a1 = store.profiles["anthropic:via:cliproxy:a1"] as VirtualAccountCredential;
    expect(a1.provider).toBe("anthropic");
    expect(a1.accountKind).toBe("subscription");
    expect(a1.metadata?.displayName).toBe("Primary Claude");
    expect(a1.keyRef).toEqual(KEY_REF);
    expect(a1.via).toEqual({
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:default",
      prefix: "a1",
      ref: "ref-a1",
      label: "CLIProxyAPI",
    });
    expect(store.agentUse?.["anthropic:via:cliproxy:a1"]).toEqual({ allowed: true, at: NOW_ISO, by: "operator" });
    expect(store.operatorDisabled?.["google-antigravity:via:cliproxy:a8"]).toEqual({ setAt: NOW - 5_000 });
    expect(store.usageStats?.["anthropic:via:cliproxy:a1"]).toEqual({ lastUsed: NOW - 3_000, errorCount: 1 });

    // Parent connection keyRef stays untouched and unpinned pool is placed not_routable.
    expect(store.profiles["cliproxy:default"]).toMatchObject({
      type: "api_key",
      provider: "cliproxy",
      keyRef: KEY_REF,
    });
    expect(store.accountPlace?.["cliproxy:default"]).toBe("not_routable");

    // Default Pool seeded preserving day-1 order (a6, a1, a8, default, direct).
    expect(readDefaultAccountPool()?.accountOrder).toEqual([
      "openai-codex:via:cliproxy:a6",
      "anthropic:via:cliproxy:a1",
      "google-antigravity:via:cliproxy:a8",
      "cliproxy:default",
      "anthropic:direct",
    ]);

    // harnessPool:* rewritten atomically.
    const harnessRow = openRoutingStoreHandle()!
      .stmt(`SELECT value_json FROM routing_settings WHERE key = 'harnessPool:claude'`)
      .get() as { value_json: string };
    expect(JSON.parse(harnessRow.value_json)).toEqual({
      accounts: [{ profileId: "anthropic:via:cliproxy:a1" }, { profileId: "anthropic:direct" }],
      out: ["google-antigravity:via:cliproxy:a8"],
    });

    // routing_rules, routing_lists, and default canonicalized with payer-pinned `@<viaProfileId>` entries.
    const table = readRoutingTable();
    expect(table.default).toEqual({
      models: [
        "google-antigravity/gemini-4-neon@google-antigravity:via:cliproxy:a8",
        "anthropic/claude-sonnet-5-5@anthropic:via:cliproxy:a1",
        "google-antigravity/claude-sonnet-5-5@google-antigravity:via:cliproxy:a8",
      ],
    });
    expect(table.lists?.main?.models).toEqual([
      "google-antigravity/gemini-4-neon@google-antigravity:via:cliproxy:a8",
      "openai-codex/gpt-6.2-sol@openai-codex:via:cliproxy:a6",
    ]);
    expect(table.rules?.[0]?.use).toEqual({
      models: [
        "google-antigravity/gemini-4-neon@google-antigravity:via:cliproxy:a8",
        "anthropic/claude-sonnet-5-5@anthropic:via:cliproxy:a1",
      ],
    });

    // Redirect tables populated for lazy O(1) session point reads.
    expect(lookupMigratedProfile("cliproxy:a1")).toBe("anthropic:via:cliproxy:a1");
    expect(lookupMigratedProfile("cliproxy:a6")).toBe("openai-codex:via:cliproxy:a6");
    expect(lookupMigratedModelRef("cliproxy/gemini-4-neon-xhigh")).toBe(
      "google-antigravity/gemini-4-neon@google-antigravity:via:cliproxy:a8",
    );

    // Idempotent marker written and second run is a strict no-op.
    expect(readVirtualAccountMigrationMarker()).toEqual({ version: 1, completedAt: NOW, migratedCount: 3 });
    const second = await migrateVirtualAccountsIfNeeded({ agentDir, skipLiveRead: true, now: () => NOW + 1000 });
    expect(second.status).toBe("already_migrated");
    expect(second.migratedCount).toBe(0);
  });

  it("enforces hard billing invariants: held, pay_per_use (own + inherited), lacking consent, agent-cleared, and unverified all fail closed", async () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF },
        // a1: explicitly held not_routable (even though verified Claude subscription!)
        "cliproxy:a1": legacyDerived("a1", "ref-a1"),
        // a2: explicitly marked pay_per_use by operator (even though verified Claude subscription!)
        "cliproxy:a2": legacyDerived("a2", "ref-a2"),
        // a6: lacked operator billing consent (accountYesSince set, no accountYes, no flat-rate ownerBilling)
        "cliproxy:a6": legacyDerived("a6", "ref-a6"),
        // a7: agent cleared billing (`cleared` trace without `default`)
        "cliproxy:a7": legacyDerived("a7", "ref-a7"),
        // a9: NOT in verified snapshots -> upstream provider & accountKind unverifiable -> fail closed!
        "cliproxy:a9": legacyDerived("a9", "ref-missing-9"),
      },
      accountYesSince: NOW - 100_000,
      accountPlace: {
        "cliproxy:a1": "not_routable",
        "cliproxy:a2": "routable",
        // a6 unplaced & no accountYes
        "cliproxy:a7": "routable",
        "cliproxy:a9": "routable",
      },
      accountKindPlaces: {
        "cliproxy:a1": { places: { "image-description": "not_routable" }, stepOpenAt: NOW - 1000 },
      },
      accountYes: {
        // Even if a9 had an old accountYes, unverified fail-closed MUST NOT allow automatic routing!
        "cliproxy:a9": { chat: { at: NOW - 5000, by: "operator", via: "page", phrase: "in_your_plan" } },
      },
      ownerBilling: {
        "cliproxy:a2": { default: { mode: "pay_per_use", at: NOW_ISO, by: "operator" } },
        "cliproxy:a7": {
          cleared: { at: NOW_ISO, by: "agent", session: "agent:main:chat-1", reason: "reset billing" },
        },
      },
    };
    writeStore(store);

    const res = await migrateVirtualAccountsIfNeeded({
      agentDir,
      snapshotsByConnection: { "cliproxy:default": VERIFIED_SNAPSHOTS },
      skipLiveRead: true,
      now: () => NOW,
    });
    expect(res.status).toBe("migrated");
    expect(res.failedClosedIds).toEqual(["cliproxy:via:cliproxy:a9"]);

    const after = readStore();

    // a1: held not_routable stays not_routable (chat + image-description + stepOpenAt).
    expect(readAccountPlace(after, "anthropic:via:cliproxy:a1", "chat")).toBe("not_routable");
    expect(readAccountPlace(after, "anthropic:via:cliproxy:a1", "image-description")).toBe("not_routable");
    expect(after.accountKindPlaces?.["anthropic:via:cliproxy:a1"]?.stepOpenAt).toBe(NOW - 1000);

    // a2: explicit pay_per_use stays pay_per_use (honored by owner-billing-read, routability, and account-plan-cost!).
    expect(accountOwnerBillingSetting(after, "anthropic:via:cliproxy:a2")?.default?.mode).toBe("pay_per_use");
    expect(resolveStoredProfileOwnerBilling(after, "anthropic:via:cliproxy:a2").mode).toBe("pay_per_use");
    expect(accountKindOfStoredProfile(after, "anthropic:via:cliproxy:a2")).toBe("api");
    expect(storedProfileCanBill(after, "anthropic:via:cliproxy:a2")).toBe(true);
    expect(accountServesOnPlan("anthropic", { profileId: "anthropic:via:cliproxy:a2" }, { store: after })).toBe(false);
    // And stays pay_per_use even after a subsequent adapter sync pass refreshes snapshots!
    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      snapshots: VERIFIED_SNAPSHOTS,
      now: () => NOW + 2000,
    });
    const postSync = readStore();
    expect(resolveStoredProfileOwnerBilling(postSync, "anthropic:via:cliproxy:a2").mode).toBe("pay_per_use");
    expect(storedProfileCanBill(postSync, "anthropic:via:cliproxy:a2")).toBe(true);
    expect(accountServesOnPlan("anthropic", { profileId: "anthropic:via:cliproxy:a2" }, { store: postSync })).toBe(
      false,
    );

    // a6: lacked operator billing consent before migration -> stays held not_routable!
    expect(readAccountPlace(after, "openai-codex:via:cliproxy:a6", "chat")).toBe("not_routable");
    expect(readAccountPlace(after, "openai-codex:via:cliproxy:a6", "image-generation")).toBe("not_routable");

    // a7: agent-cleared billing -> stays api & not_routable!
    expect(after.ownerBilling?.["openai:via:cliproxy:a7"]?.cleared).toBeDefined();
    expect(readAccountPlace(after, "openai:via:cliproxy:a7", "chat")).toBe("not_routable");

    // a9: unverified -> failed closed as accountKind: "api" & not_routable, accountYes stripped!
    const a9 = after.profiles["cliproxy:via:cliproxy:a9"] as VirtualAccountCredential;
    expect(a9.provider).toBe("cliproxy");
    expect(a9.accountKind).toBe("api");
    expect(readAccountPlace(after, "cliproxy:via:cliproxy:a9", "chat")).toBe("not_routable");
    expect(after.accountYes?.["cliproxy:via:cliproxy:a9"]).toBeUndefined();
  });

  it("preserves parent-inherited pay_per_use even when RouterManagementView is cold at startup", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF },
        "cliproxy:a1": legacyDerived("a1", "ref-a1"),
      },
      ownerBilling: {
        "cliproxy:default": { default: { mode: "pay_per_use", at: NOW_ISO, by: "operator" } },
      },
    };
    const outcome = applyVirtualAccountMigrationToStore(store, {
      snapshotsByConnection: { "cliproxy:default": VERIFIED_SNAPSHOTS },
      now: NOW,
    });
    expect(outcome.changed).toBe(true);
    expect(store.ownerBilling?.["anthropic:via:cliproxy:a1"]?.default?.mode).toBe("pay_per_use");
    expect(storedProfileCanBill(store, "anthropic:via:cliproxy:a1")).toBe(true);
  });

  it("is offline-boot safe: leaves legacy profiles untouched when router is unreachable and completes on first successful sync", async () => {
    writeStore({
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF },
        "cliproxy:a1": legacyDerived("a1", "ref-a1", { displayName: "Offline Safe Claude" }),
      },
      accountPlace: { "cliproxy:a1": "not_routable" },
    });

    // Boot while offline (no cached view, no live read): nothing modified, marker NOT set.
    const offline = await migrateVirtualAccountsIfNeeded({
      agentDir,
      skipLiveRead: true,
      now: () => NOW,
    });
    expect(offline.status).toBe("deferred_offline");
    expect(offline.pendingOfflineConnections).toEqual(["cliproxy:default"]);
    expect(readVirtualAccountMigrationMarker()).toBeUndefined();
    expect(readStore().profiles["cliproxy:a1"]).toBeDefined();
    expect(readStore().profiles["anthropic:via:cliproxy:a1"]).toBeUndefined();

    // First successful sync retries migration automatically using the live snapshots!
    const syncRes = await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      snapshots: [VERIFIED_SNAPSHOTS[0]],
      now: () => NOW + 30_000,
    });
    expect(syncRes).toBeDefined();
    const afterSync = readStore();
    expect(afterSync.profiles["cliproxy:a1"]).toBeUndefined();
    const migrated = afterSync.profiles["anthropic:via:cliproxy:a1"] as VirtualAccountCredential;
    expect(migrated).toBeDefined();
    expect(migrated.metadata?.displayName).toBe("Offline Safe Claude");
    expect(readAccountPlace(afterSync, "anthropic:via:cliproxy:a1", "chat")).toBe("not_routable");
    expect(readVirtualAccountMigrationMarker()?.version).toBe(1);
    expect(lookupMigratedProfile("cliproxy:a1")).toBe("anthropic:via:cliproxy:a1");
  });

  it("can migrate using cached adapter snapshots when available at boot", async () => {
    setAdapterSnapshots("cliproxy", [
      {
        provider: "google-antigravity",
        accountKind: "subscription",
        ref: "ref-a8",
        prefix: "a8",
        servedModels: ["gemini-4-neon"],
        servedKinds: ["chat", "image-description", "pdf-reading"],
        wireModelIds: { "gemini-4-neon": "gemini-4-neon-xhigh" },
        label: "CLIProxyAPI",
        observedAt: NOW,
      },
    ]);
    writeStore({
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF },
        "cliproxy:a8": legacyDerived("a8", "ref-a8"),
      },
      accountPlace: { "cliproxy:a8": "not_routable" },
    });

    const res = await migrateVirtualAccountsIfNeeded({ agentDir, skipLiveRead: true, now: () => NOW });
    expect(res.status).toBe("migrated");
    expect(res.migratedProfiles).toEqual({ "cliproxy:a8": "google-antigravity:via:cliproxy:a8" });
    expect(res.migratedModelRefs["cliproxy/gemini-4-neon-xhigh"]).toBe(
      "google-antigravity/gemini-4-neon@google-antigravity:via:cliproxy:a8",
    );
  });

  it("buildUnambiguousMigratedModelRefs excludes models served by multiple upstream providers", () => {
    const refs = buildUnambiguousMigratedModelRefs({
      connectionProvider: "cliproxy",
      accounts: [
        { provider: "anthropic", prefix: "a1", servedModels: ["claude-sonnet-5-5", "claude-opus-5-5"] },
        {
          provider: "google-antigravity",
          prefix: "a8",
          servedModels: ["claude-sonnet-5-5", "gemini-4-neon"],
          wireModelIds: { "gemini-4-neon": "gemini-4-neon-xhigh" },
        },
      ],
    });
    expect(refs["cliproxy/claude-opus-5-5"]).toBe("anthropic/claude-opus-5-5");
    expect(refs["cliproxy/gemini-4-neon"]).toBe("google-antigravity/gemini-4-neon");
    expect(refs["cliproxy/gemini-4-neon-xhigh"]).toBe("google-antigravity/gemini-4-neon");
    expect(refs["cliproxy/a1/claude-sonnet-5-5"]).toBe("anthropic/claude-sonnet-5-5");
    expect(refs["cliproxy/a8/claude-sonnet-5-5"]).toBe("google-antigravity/claude-sonnet-5-5");
    // Ambiguous across anthropic + google-antigravity -> omitted!
    expect(refs["cliproxy/claude-sonnet-5-5"]).toBeUndefined();
  });

  it("aborts without mutating auth-profiles.json when routing.db redirect writes fail or store is unavailable", async () => {
    writeStore({
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF },
        "cliproxy:a1": legacyDerived("a1", "ref-a1"),
      },
      accountPlace: { "cliproxy:a1": "routable" },
      accountYes: { "cliproxy:a1": { chat: { at: NOW, by: "operator", via: "page", phrase: "in_your_plan" } } },
    });

    const unavailableRes = await migrateVirtualAccountsIfNeeded({
      agentDir,
      snapshotsByConnection: { "cliproxy:default": VERIFIED_SNAPSHOTS },
      skipLiveRead: true,
      routingDeps: { isRoutingStoreReadable: () => false },
      now: () => NOW,
    });
    expect(unavailableRes.status).toBe("store_unavailable");
    expect(readStore().profiles["cliproxy:a1"]).toBeDefined();
    expect(readStore().profiles["anthropic:via:cliproxy:a1"]).toBeUndefined();
    expect(readVirtualAccountMigrationMarker()).toBeUndefined();

    const writeFailRes = await migrateVirtualAccountsIfNeeded({
      agentDir,
      snapshotsByConnection: { "cliproxy:default": VERIFIED_SNAPSHOTS },
      skipLiveRead: true,
      routingDeps: {
        writeMigratedProfiles: () => {
          throw new Error("SQLITE_BUSY");
        },
      },
      now: () => NOW,
    });
    expect(writeFailRes.status).toBe("store_unavailable");
    expect(readStore().profiles["cliproxy:a1"]).toBeDefined();
    expect(readStore().profiles["anthropic:via:cliproxy:a1"]).toBeUndefined();
    expect(readVirtualAccountMigrationMarker()).toBeUndefined();

    // Recovery after routing.db becomes writable migrates cleanly and stamps the marker.
    const recoveredRes = await migrateVirtualAccountsIfNeeded({
      agentDir,
      snapshotsByConnection: { "cliproxy:default": VERIFIED_SNAPSHOTS },
      skipLiveRead: true,
      now: () => NOW + 1000,
    });
    expect(recoveredRes.status).toBe("migrated");
    expect(readStore().profiles["anthropic:via:cliproxy:a1"]).toBeDefined();
    expect(lookupMigratedProfile("cliproxy:a1")).toBe("anthropic:via:cliproxy:a1");
    expect(readVirtualAccountMigrationMarker()?.version).toBe(1);
  });

  it("keeps completion marker unset when retargetRoutingReferences returns null and replays on restart", async () => {
    const handle = openRoutingStoreHandle();
    if (!handle) {
      throw new Error("expected open routing store handle");
    }
    handle.db
      .prepare("INSERT OR REPLACE INTO routing_settings (key, value_json) VALUES (?, ?)")
      .run("harnessPool:claude", JSON.stringify({ accounts: [{ profileId: "cliproxy:a1", label: "a1" }], out: [] }));

    writeStore({
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF },
        "cliproxy:a1": legacyDerived("a1", "ref-a1"),
      },
      accountPlace: { "cliproxy:a1": "routable" },
    });

    // Simulate routing.db becoming unavailable during Step 3 (`retargetRoutingReferences` returns null).
    const first = await migrateVirtualAccountsIfNeeded({
      agentDir,
      snapshotsByConnection: { "cliproxy:default": VERIFIED_SNAPSHOTS },
      skipLiveRead: true,
      routingDeps: { retargetRoutingReferences: async () => null },
      now: () => NOW,
    });
    expect(first.status).toBe("store_unavailable");
    expect(readVirtualAccountMigrationMarker()).toBeUndefined();
    expect(lookupMigratedProfile("cliproxy:a1")).toBe("anthropic:via:cliproxy:a1");
    const harnessBeforeRestart = handle.db
      .prepare("SELECT value_json FROM routing_settings WHERE key = ?")
      .get("harnessPool:claude") as { value_json: string };
    expect(JSON.parse(harnessBeforeRestart.value_json).accounts[0].profileId).toBe("cliproxy:a1");

    // Simulated restart with healthy routing.db replays Step 3 from durable migrated_profiles and stamps marker.
    resetVirtualAccountMigrationForTests();
    const replay = await migrateVirtualAccountsIfNeeded({
      agentDir,
      skipLiveRead: true,
      now: () => NOW + 2000,
    });
    expect(replay.status).toBe("noop_no_legacy");
    expect(readVirtualAccountMigrationMarker()?.version).toBe(1);
    const harnessAfterRestart = handle.db
      .prepare("SELECT value_json FROM routing_settings WHERE key = ?")
      .get("harnessPool:claude") as { value_json: string };
    expect(JSON.parse(harnessAfterRestart.value_json).accounts[0].profileId).toBe("anthropic:via:cliproxy:a1");
    expect(readDefaultAccountPool()?.accountOrder).toContain("anthropic:via:cliproxy:a1");
  });

  it("defers absent legacy profiles untouched when cached management view is empty or partial while offline", async () => {
    writeStore({
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF },
        "cliproxy:a1": legacyDerived("a1", "ref-a1"),
        "cliproxy:a6": legacyDerived("a6", "ref-a6"),
      },
      accountPlace: { "cliproxy:a1": "routable", "cliproxy:a6": "routable" },
    });

    // Empty cache while offline -> defers everything untouched, never deletes legacy rows.
    setAdapterSnapshots("cliproxy", []);
    const emptyRes = await migrateVirtualAccountsIfNeeded({ agentDir, skipLiveRead: true, now: () => NOW });
    expect(emptyRes.status).toBe("deferred_offline");
    expect(emptyRes.pendingOfflineConnections).toEqual(["cliproxy:default"]);
    expect(readStore().profiles["cliproxy:a1"]).toBeDefined();
    expect(readStore().profiles["cliproxy:a6"]).toBeDefined();
    expect(readVirtualAccountMigrationMarker()).toBeUndefined();

    // Partial cache (only a1 present, a6 absent) -> migrates a1, defers a6 untouched, leaves marker unset.
    setAdapterSnapshots("cliproxy", [
      {
        provider: "anthropic",
        accountKind: "subscription",
        ref: "ref-a1",
        prefix: "a1",
        servedModels: ["claude-sonnet-5-5"],
        servedKinds: ["chat", "image-description", "pdf-reading"],
        label: "CLIProxyAPI",
        observedAt: NOW + 1000,
      },
    ]);
    const partialRes = await migrateVirtualAccountsIfNeeded({ agentDir, skipLiveRead: true, now: () => NOW + 1000 });
    expect(partialRes.status).toBe("partial_offline");
    expect(partialRes.migratedProfiles).toEqual({ "cliproxy:a1": "anthropic:via:cliproxy:a1" });
    expect(partialRes.deferredProfileIds).toEqual(["cliproxy:a6"]);
    expect(partialRes.pendingOfflineConnections).toEqual(["cliproxy:default"]);
    expect(readStore().profiles["anthropic:via:cliproxy:a1"]).toBeDefined();
    expect(readStore().profiles["cliproxy:a6"]).toBeDefined();
    expect(readStore().profiles["cliproxy:via:cliproxy:a6"]).toBeUndefined();
    expect(readVirtualAccountMigrationMarker()).toBeUndefined();
  });

  it("defers unknown cached credential types untouched offline, and fails closed only on authoritative live evidence", async () => {
    setAdapterSnapshots("cliproxy", [
      {
        provider: "cliproxy",
        accountKind: "api",
        ref: "ref-a9",
        prefix: "a9",
        servedModels: ["mystery-1"],
        servedKinds: ["chat"],
        label: "CLIProxyAPI",
        observedAt: NOW,
      },
    ]);
    writeStore({
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF },
        "cliproxy:a9": legacyDerived("a9", "ref-a9"),
      },
      accountPlace: { "cliproxy:a9": "routable" },
      accountYes: { "cliproxy:a9": { chat: { at: NOW, by: "operator", via: "page", phrase: "in_your_plan" } } },
    });

    // Offline cache-only unknown type MUST defer untouched, preserving original profile/consent and leaving marker unset.
    const cacheRes = await migrateVirtualAccountsIfNeeded({ agentDir, skipLiveRead: true, now: () => NOW });
    expect(cacheRes.status).toBe("deferred_offline");
    expect(cacheRes.deferredProfileIds).toEqual(["cliproxy:a9"]);
    expect(cacheRes.pendingOfflineConnections).toEqual(["cliproxy:default"]);
    expect(readStore().profiles["cliproxy:a9"]).toBeDefined();
    expect(readStore().profiles["cliproxy:via:cliproxy:a9"]).toBeUndefined();
    expect(readStore().accountYes?.["cliproxy:a9"]?.chat?.phrase).toBe("in_your_plan");
    expect(readVirtualAccountMigrationMarker()).toBeUndefined();

    // Authoritative LIVE snapshot with unknown/unmapped type fails closed (`api`, `not_routable`, zero consent transfer).
    const liveRes = await migrateVirtualAccountsIfNeeded({
      agentDir,
      snapshotsByConnection: {
        "cliproxy:default": [
          {
            provider: "cliproxy",
            accountKind: "api",
            ref: "ref-a9",
            prefix: "a9",
            servedModels: ["mystery-1"],
            servedKinds: ["chat"],
            label: "CLIProxyAPI",
            observedAt: NOW + 1000,
          },
        ],
      },
      snapshotSourceByConnection: { "cliproxy:default": "live" },
      skipLiveRead: true,
      now: () => NOW + 1000,
    });
    expect(liveRes.status).toBe("migrated");
    expect(liveRes.failedClosedIds).toEqual(["cliproxy:via:cliproxy:a9"]);
    const store = readStore();
    const migrated = store.profiles["cliproxy:via:cliproxy:a9"] as VirtualAccountCredential;
    expect(migrated).toBeDefined();
    expect(migrated.accountKind).toBe("api");
    expect(readAccountPlace(store, "cliproxy:via:cliproxy:a9", "chat")).toBe("not_routable");
    expect(store.accountYes?.["cliproxy:via:cliproxy:a9"]).toBeUndefined();
  });

  it("replays all durable redirects from an earlier failed-rewrite batch when a second deferred parent finishes", async () => {
    const handle = openRoutingStoreHandle();
    if (!handle) {
      throw new Error("expected open routing store handle");
    }
    handle.db.prepare("INSERT OR REPLACE INTO routing_settings (key, value_json) VALUES (?, ?)").run(
      "harnessPool:claude",
      JSON.stringify({
        accounts: [
          { profileId: "cliproxy:a1", label: "a1" },
          { profileId: "cliproxy-b:b1", label: "b1" },
        ],
        out: [],
      }),
    );

    writeStore({
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF },
        "cliproxy:a1": legacyDerived("a1", "ref-a1"),
        "cliproxy-b:default": { type: "api_key", provider: "cliproxy-b", keyRef: KEY_REF },
        "cliproxy-b:b1": {
          type: "api_key",
          provider: "cliproxy-b",
          keyRef: { ...KEY_REF },
          metadata: {
            routerDerivedFrom: "cliproxy-b:default",
            routerPrefix: "b1",
            routerRef: "ref-b1",
          },
        },
      },
      accountPlace: { "cliproxy:a1": "routable", "cliproxy-b:b1": "routable" },
    });

    // Run 1: Parent A is online, Parent B is offline/deferred, AND retargetRoutingReferences fails (returns null).
    const run1 = await migrateVirtualAccountsIfNeeded({
      agentDir,
      snapshotsByConnection: { "cliproxy:default": VERIFIED_SNAPSHOTS },
      skipLiveRead: true,
      routingDeps: { retargetRoutingReferences: async () => null },
      now: () => NOW,
    });
    expect(run1.status).toBe("store_unavailable");
    expect(run1.pendingOfflineConnections).toEqual(["cliproxy-b:default"]);
    expect(readVirtualAccountMigrationMarker()).toBeUndefined();
    expect(lookupMigratedProfile("cliproxy:a1")).toBe("anthropic:via:cliproxy:a1");
    expect(readStore().profiles["cliproxy-b:b1"]).toBeDefined();

    // Run 2 (restart): legacy B is still present, so no-legacy branch does NOT run.
    // When Parent B migrates with healthy routing.db, Step 3 MUST replay BOTH A's durable redirects AND B's redirects.
    resetVirtualAccountMigrationForTests();
    const run2 = await migrateVirtualAccountsIfNeeded({
      agentDir,
      snapshotsByConnection: {
        "cliproxy-b:default": [
          {
            provider: "anthropic",
            accountKind: "subscription",
            ref: "ref-b1",
            prefix: "b1",
            servedModels: ["claude-sonnet-5-5"],
            servedKinds: ["chat", "image-description", "pdf-reading"],
            display: { email: "claude-b@example.com", plan: "pro", status: "active" },
            label: "CLIProxyAPI B",
            observedAt: NOW + 2000,
          },
        ],
      },
      adapterIdByConnection: { "cliproxy-b:default": "cliproxy-b" },
      skipLiveRead: true,
      now: () => NOW + 2000,
    });
    expect(run2.status).toBe("migrated");
    expect(readVirtualAccountMigrationMarker()?.version).toBe(1);
    const harnessAfter = handle.db
      .prepare("SELECT value_json FROM routing_settings WHERE key = ?")
      .get("harnessPool:claude") as { value_json: string };
    const parsedHarness = JSON.parse(harnessAfter.value_json) as { accounts: Array<{ profileId: string }> };
    expect(parsedHarness.accounts.map((a) => a.profileId)).toEqual([
      "anthropic:via:cliproxy:a1",
      "anthropic:via:cliproxy-b:b1",
    ]);
    const defaultOrder = readDefaultAccountPool()?.accountOrder ?? [];
    expect(defaultOrder).toContain("anthropic:via:cliproxy:a1");
    expect(defaultOrder).toContain("anthropic:via:cliproxy-b:b1");
  });

  it("does not fall through to prefix matching or transfer consent when an explicit stored routerRef differs", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF },
        "cliproxy:a1": legacyDerived("a1", "ref-old-account"),
      },
      accountPlace: { "cliproxy:a1": "routable" },
      accountYes: { "cliproxy:a1": { chat: { at: NOW, by: "operator", via: "page", phrase: "in_your_plan" } } },
    };

    const res = applyVirtualAccountMigrationToStore(store, {
      snapshotsByConnection: {
        "cliproxy:default": [
          {
            provider: "anthropic",
            accountKind: "subscription",
            ref: "ref-different-account",
            prefix: "a1",
            servedModels: ["claude-sonnet-5-5"],
            servedKinds: ["chat", "image-description", "pdf-reading"],
            display: { email: "new-claude@example.com", plan: "max", status: "active" },
            label: "CLIProxyAPI",
            observedAt: NOW,
          },
        ],
      },
      snapshotSourceByConnection: { "cliproxy:default": "live" },
      now: NOW,
    });

    expect(res.failedClosedIds).toEqual(["cliproxy:via:cliproxy:a1"]);
    expect(store.profiles["anthropic:via:cliproxy:a1"]).toBeUndefined();
    expect(store.profiles["cliproxy:via:cliproxy:a1"]).toBeDefined();
    expect(readAccountPlace(store, "cliproxy:via:cliproxy:a1", "chat")).toBe("not_routable");
    expect(store.accountYes?.["cliproxy:via:cliproxy:a1"]).toBeUndefined();
  });
});
