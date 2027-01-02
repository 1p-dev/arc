import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolvePlayerOneCanonicalAuthDir } from "../../canon/paths.js";
import type { ProviderAuth } from "../../infra/provider-usage.auth.js";
import { providerUsageOrchestrator } from "../../infra/provider-usage.orchestrator.js";
import type { ProviderUsageSnapshot } from "../../infra/provider-usage.types.js";
import { setCatalogChangedSink } from "../providers/events.js";
import { closeProvidersStore, setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import {
  clearAdapterSnapshotsForTests,
  clearVirtualAccountAdaptersForTests,
  type VirtualAccountAdapter,
  type VirtualAccountSnapshot,
} from "../providers/virtual-account-adapter.js";
import { DEFAULT_ACCOUNT_POOL_ID, DEFAULT_ACCOUNT_POOL_NAME, writeAccountPool } from "../routing/pools-store.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../routing/store.js";
import { clearRestingAccountsForTests, isAccountResting } from "./account-rest.js";
import { syncAdapterAccounts } from "./adapter-sync.js";
import { storedProfileBill } from "./may-bill.js";
import { checkOnboardStatus } from "./onboard-status.js";
import { resolveAuthProfileOrder } from "./order.js";
import { recheckAuthSingleStoreEnabled } from "./paths.js";
import { resolvePayerAffinityProfiles } from "./payer-affinity.js";
import { placeSessionAccount, type SessionPlacementDeps } from "./place-session-account.js";
import { heldReadingOf } from "./placement-reading.js";
import { RecentPlacements } from "./placement-recent.js";
import { billingPhraseOfStoredProfile } from "./routability.js";
import { selectAuthProfile } from "./select.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "./store.js";
import type { AuthProfileStore, VirtualAccountCredential } from "./types.js";
import { isProfileInCooldown } from "./usage.js";

const ROUTER_PROFILE = "cliproxy:default";
const A1 = "anthropic:via:cliproxy:a1";
const A2 = "anthropic:via:cliproxy:a2";
const DIRECT = "anthropic:default";
const API_KEY_PROFILE = "anthropic:api-key";
const KEY_REF = { source: "vault" as const, provider: "player-one" as const, id: "item-cliproxy-client" };
const ROUTER_KEY = "inert-router-client-key"; // secret-scan-ok: inert fixture
const MINUTE = 60_000;
const NOW = Date.UTC(2026, 11, 30, 12, 0, 0);

function makeAdapter(): VirtualAccountAdapter {
  return {
    id: "cliproxy",
    listAccounts: async () => [],
    nameAccounts: async () => ({ ok: true, results: [] }),
    prepareRequest: () => null,
    fetchAccountUsage: async () => ({ provider: "anthropic", displayName: "Claude", windows: [] }),
    classifyError: () => ({
      kind: "upstream_error",
      retryable: false,
      reason: "test",
      trace: { connectionProfileId: ROUTER_PROFILE },
    }),
    connectionHealth: () => ({ healthy: true }),
  };
}

function claudeSnapshot(
  prefix: string,
  status: NonNullable<VirtualAccountSnapshot["display"]>["status"],
): VirtualAccountSnapshot {
  return {
    provider: "anthropic",
    accountKind: "subscription",
    ref: `ref-${prefix}`,
    prefix,
    servedModels: ["claude-opus-5-5"],
    servedKinds: ["chat"],
    display: { email: `${prefix}@example.test`, plan: "max", status }, // pii-ok: fake
    label: "CLIProxyAPI",
    observedAt: NOW,
  };
}

function virtualAuth(profileId: string, prefix: string): ProviderAuth {
  return {
    provider: "anthropic",
    profileId,
    token: `router-client-key-${prefix}`, // secret-scan-ok: inert fixture
    viaLabel: "CLIProxyAPI",
    virtualAccount: {
      via: {
        adapter: "cliproxy",
        connectionProfileId: ROUTER_PROFILE,
        prefix,
        ref: `ref-${prefix}`,
        label: "CLIProxyAPI",
      },
      connectionProviderId: "cliproxy",
      baseUrl: "http://127.0.0.1:8317/v1",
      routerRoot: "http://127.0.0.1:8317",
      upstreamProvider: "anthropic",
      accountKind: "subscription",
    },
  };
}

function okUsage(auth: ProviderAuth, usedPercent: number): ProviderUsageSnapshot {
  return {
    provider: auth.provider,
    displayName: "Claude",
    profileId: auth.profileId,
    viaLabel: "CLIProxyAPI",
    status: "active",
    windows: [
      { label: "5h", usedPercent, accountWide: true },
      { label: "Week", usedPercent: 10, accountWide: true },
    ],
  };
}

function signedOutUsage(auth: ProviderAuth, retryAt: number): ProviderUsageSnapshot {
  return {
    provider: auth.provider,
    displayName: "Claude",
    profileId: auth.profileId,
    viaLabel: "CLIProxyAPI",
    status: "needs-sign-in",
    windows: [],
    error: "Signed out",
    issue: {
      reason: "auth",
      severity: "error",
      title: "Signed out",
      message: "Sign in again.",
      action: "reconnect",
      actionLabel: "Sign in again",
      attention: true,
    },
    refreshIssue: {
      message: "Signed out",
      observedAt: retryAt - 10 * MINUTE,
      retryAt,
      issue: {
        reason: "auth",
        severity: "error",
        title: "Signed out",
        message: "Sign in again.",
        action: "reconnect",
        actionLabel: "Sign in again",
        attention: true,
      },
    },
  };
}

function rateLimitUsage(auth: ProviderAuth, retryAt: number): ProviderUsageSnapshot {
  return {
    provider: auth.provider,
    displayName: "Claude",
    profileId: auth.profileId,
    viaLabel: "CLIProxyAPI",
    windows: [],
    error: "HTTP 429: rate limited",
    issue: {
      reason: "rate_limit",
      severity: "warning",
      title: "Rate limited",
      message: "Wait.",
      action: "wait",
      actionLabel: "Wait",
      attention: false,
    },
    refreshIssue: {
      message: "HTTP 429: rate limited",
      observedAt: retryAt - 30 * MINUTE,
      retryAt,
      issue: {
        reason: "rate_limit",
        severity: "warning",
        title: "Rate limited",
        message: "Wait.",
        action: "wait",
        actionLabel: "Wait",
        attention: false,
      },
    },
  };
}

describe("router signed-out label, sync transitions, and routing invariance", () => {
  let tmpDir: string;
  let stateDir: string;
  let authDir: string;
  let prevSingleStore: string | undefined;

  beforeEach(() => {
    prevSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "router-signed-out-label-"));
    stateDir = path.join(tmpDir, "state");
    fs.mkdirSync(path.join(stateDir, "agents", "default", "agent"), { recursive: true });
    const configPath = path.join(stateDir, "1p.json");
    fs.writeFileSync(configPath, "{}\n", "utf8");
    vi.stubEnv("PLAYER_ONE_STATE_DIR", stateDir);
    vi.stubEnv("PLAYER_ONE_CONFIG_PATH", configPath);
    vi.stubEnv("HOME", tmpDir);
    vi.stubEnv("USERPROFILE", tmpDir);
    recheckAuthSingleStoreEnabled();
    authDir = path.join(stateDir, "agents", "default", "agent");
    fs.mkdirSync(authDir, { recursive: true });
    fs.mkdirSync(resolvePlayerOneCanonicalAuthDir(), { recursive: true });
    setProvidersDbPathForTests(path.join(stateDir, "providers.db"));
    setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
    upsertProvider(
      {
        id: "cliproxy",
        type: "cliproxy",
        baseUrl: "http://127.0.0.1:8317/v1",
        enabled: true,
        discovery: true,
      },
      "seed",
    );
  });

  afterEach(() => {
    setCatalogChangedSink(null);
    providerUsageOrchestrator.reset();
    clearVirtualAccountAdaptersForTests();
    clearAdapterSnapshotsForTests();
    clearRuntimeAuthProfileStoreSnapshots();
    clearRestingAccountsForTests();
    closeProvidersStore();
    setProvidersDbPathForTests(null);
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    vi.unstubAllEnvs();
    if (prevSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = prevSingleStore;
    }
    recheckAuthSingleStoreEnabled();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeAuthStore(store: AuthProfileStore, dir: string = authDir): void {
    fs.writeFileSync(path.join(dir, "auth-profiles.json"), JSON.stringify(store), "utf8");
  }

  it("emits routerSignInFailed on onboard.status only while the router flags sign_in_failed, leaving direct and API-key accounts unchanged", () => {
    const baseStore = (status: "sign_in_failed" | "active"): AuthProfileStore => ({
      version: 1,
      profiles: {
        [ROUTER_PROFILE]: { type: "api_key", provider: "cliproxy", key: ROUTER_KEY },
        [DIRECT]: {
          type: "oauth",
          provider: "anthropic",
          access: "inert-access-token", // secret-scan-ok: inert fixture
          refresh: "inert-refresh-token", // secret-scan-ok: inert fixture
          expires: NOW + 3_600_000,
        },
        [API_KEY_PROFILE]: {
          type: "api_key",
          provider: "anthropic",
          key: "inert-real-anthropic-key", // secret-scan-ok: inert fixture
        },
        [A1]: {
          type: "api_key",
          provider: "anthropic",
          key: ROUTER_KEY,
          accountKind: "subscription",
          servedModels: ["claude-opus-5-5"],
          servedKinds: ["chat"],
          display: { email: "a1@example.test", status }, // pii-ok: fake
          via: {
            adapter: "cliproxy",
            connectionProfileId: ROUTER_PROFILE,
            prefix: "a1",
            ref: "ref-a1",
            label: "CLIProxyAPI",
          },
        } as VirtualAccountCredential,
      },
    });

    writeAuthStore(baseStore("sign_in_failed"));
    const flagged = new Map(checkOnboardStatus(stateDir).providers.map((row) => [row.id, row]));
    expect(flagged.get(A1)?.routerSignInFailed).toBe(true);
    expect(flagged.get(DIRECT)?.routerSignInFailed).toBeUndefined();
    expect(flagged.get(API_KEY_PROFILE)?.routerSignInFailed).toBeUndefined();

    writeAuthStore(baseStore("active"));
    const cleared = new Map(checkOnboardStatus(stateDir).providers.map((row) => [row.id, row]));
    expect(cleared.get(A1)?.routerSignInFailed).toBeUndefined();
    expect(cleared.get(DIRECT)?.routerSignInFailed).toBeUndefined();
    expect(cleared.get(API_KEY_PROFILE)?.routerSignInFailed).toBeUndefined();
  });

  it("keeps a provider 401 hold across three background syncs when the router says active (no flicker, no extra provider call) and clears it on operator Sync", async () => {
    const events: string[] = [];
    setCatalogChangedSink((reason) => events.push(reason));
    const adapter = makeAdapter();
    const agentDir = path.join(stateDir, "agents", "default", "agent");
    writeAuthStore(
      {
        version: 1,
        profiles: {
          [ROUTER_PROFILE]: { type: "api_key", provider: "cliproxy", keyRef: KEY_REF },
        },
        accountPlace: { [ROUTER_PROFILE]: "routable" },
      },
      agentDir,
    );

    // Initial sync registers a1 (active) and a2 (active).
    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter,
      snapshots: [claudeSnapshot("a1", "active"), claudeSnapshot("a2", "active")],
      now: () => NOW,
    });

    // Establish held usage windows, then a1 hits a real provider 401 (10m hold) and a2 hits a 429 (30m hold).
    const authA1 = virtualAuth(A1, "a1");
    const authA2 = virtualAuth(A2, "a2");
    await providerUsageOrchestrator.load({
      auths: [authA1, authA2],
      now: NOW,
      read: async (auth) => okUsage(auth, 35),
    });
    const tFail = NOW + 10 * MINUTE;
    await providerUsageOrchestrator.load({
      auths: [authA1, authA2],
      now: tFail,
      awaitRefresh: true,
      read: async (auth) =>
        auth.profileId === A1 ? signedOutUsage(auth, tFail + 10 * MINUTE) : rateLimitUsage(auth, tFail + 30 * MINUTE),
    });

    // Three background syncs where the router still calls a1 active must NOT clear the 401 hold or ask the provider again.
    events.length = 0;
    const providerRead = vi.fn(async (auth: ProviderAuth) => okUsage(auth, 20));
    for (let i = 1; i <= 3; i += 1) {
      await syncAdapterAccounts({
        provider: "cliproxy",
        agentDir,
        adapter,
        snapshots: [claudeSnapshot("a1", "active"), claudeSnapshot("a2", "active")],
        now: () => tFail + i * MINUTE,
      });
      const held = providerUsageOrchestrator.peekSnapshots(tFail + i * MINUTE).find((s) => s.profileId === A1);
      expect(held?.status).toBe("needs-sign-in");
      expect(held?.refreshIssue?.message).toBe("Signed out");
      await providerUsageOrchestrator.load({
        auths: [authA1, authA2],
        now: tFail + i * MINUTE,
        read: providerRead,
      });
    }
    expect(providerRead).not.toHaveBeenCalled();
    expect(events).toEqual([]);

    // Operator Sync (`clearSignedOutHolds: true`) clears a1's held 401 (preserving held windows) and leaves a2's 429 untouched.
    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter,
      clearSignedOutHolds: true,
      snapshots: [claudeSnapshot("a1", "active"), claudeSnapshot("a2", "active")],
      now: () => tFail + 4 * MINUTE,
    });
    const afterSync = providerUsageOrchestrator.peekSnapshots(tFail + 4 * MINUTE);
    expect(afterSync.find((s) => s.profileId === A1)).toMatchObject({
      status: "active",
      refreshIssue: undefined,
      windows: [
        { label: "5h", usedPercent: 35, accountWide: true },
        { label: "Week", usedPercent: 10, accountWide: true },
      ],
    });
    expect(afterSync.find((s) => s.profileId === A2)?.refreshIssue?.issue?.reason).toBe("rate_limit");

    await providerUsageOrchestrator.load({
      auths: [authA1, authA2],
      now: tFail + 4 * MINUTE,
      read: providerRead,
    });
    expect(providerRead.mock.calls.map(([auth]) => auth.profileId)).toEqual([A1]);
  });

  it("emits statusChanged on flag set or pause (zero provider calls) and clears the hold + emits signInCleared once on recovery", async () => {
    const events: string[] = [];
    setCatalogChangedSink((reason) => events.push(reason));
    const adapter = makeAdapter();
    const agentDir = path.join(stateDir, "agents", "default", "agent");
    writeAuthStore(
      {
        version: 1,
        profiles: { [ROUTER_PROFILE]: { type: "api_key", provider: "cliproxy", keyRef: KEY_REF } },
        accountPlace: { [ROUTER_PROFILE]: "routable" },
      },
      agentDir,
    );

    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter,
      snapshots: [claudeSnapshot("a1", "active")],
      now: () => NOW,
    });
    const authA1 = virtualAuth(A1, "a1");
    await providerUsageOrchestrator.load({
      auths: [authA1],
      now: NOW,
      read: async (auth) => okUsage(auth, 30),
    });

    // Router flags sign_in_failed: emits statusChanged only, does not clear or reread usage.
    events.length = 0;
    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter,
      snapshots: [claudeSnapshot("a1", "sign_in_failed")],
      now: () => NOW + MINUTE,
    });
    expect(events).toEqual(["router.statusChanged"]);
    const providerRead = vi.fn(async (auth: ProviderAuth) => okUsage(auth, 10));
    await providerUsageOrchestrator.load({ auths: [authA1], now: NOW + 2 * MINUTE, read: providerRead });
    expect(providerRead).not.toHaveBeenCalled();

    // Flag clears to active: emits signInCleared and triggers exactly one usage reread.
    events.length = 0;
    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter,
      snapshots: [claudeSnapshot("a1", "active")],
      now: () => NOW + 3 * MINUTE,
    });
    expect(events).toEqual(["router.signInCleared"]);
    await providerUsageOrchestrator.load({ auths: [authA1], now: NOW + 3 * MINUTE, read: providerRead });
    expect(providerRead).toHaveBeenCalledTimes(1);

    // Next load stays inside the 10m floor.
    await providerUsageOrchestrator.load({ auths: [authA1], now: NOW + 4 * MINUTE, read: providerRead });
    expect(providerRead).toHaveBeenCalledTimes(1);

    // Transitioning from sign_in_failed to disabled_upstream emits statusChanged only (no usage reread).
    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter,
      snapshots: [claudeSnapshot("a1", "sign_in_failed")],
      now: () => NOW + 5 * MINUTE,
    });
    events.length = 0;
    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter,
      snapshots: [claudeSnapshot("a1", "disabled_upstream")],
      now: () => NOW + 6 * MINUTE,
    });
    expect(events).toEqual(["router.statusChanged"]);
    await providerUsageOrchestrator.load({ auths: [authA1], now: NOW + 6 * MINUTE, read: providerRead });
    expect(providerRead).toHaveBeenCalledTimes(1);
  });

  it("keeps account choice, order, placement, rest, and payer identical while flagged and after sync really clears the flag and 401 hold", async () => {
    const adapter = makeAdapter();
    const agentDir = path.join(stateDir, "agents", "default", "agent");
    writeAuthStore(
      {
        version: 1,
        profiles: {
          [ROUTER_PROFILE]: { type: "api_key", provider: "cliproxy", keyRef: KEY_REF },
          [DIRECT]: {
            type: "oauth",
            provider: "anthropic",
            access: "inert-access-token", // secret-scan-ok: inert fixture
            refresh: "inert-refresh-token", // secret-scan-ok: inert fixture
            expires: NOW + 3_600_000,
          },
          [API_KEY_PROFILE]: {
            type: "api_key",
            provider: "anthropic",
            key: "inert-real-anthropic-key", // secret-scan-ok: inert fixture
          },
        },
        accountPlace: {
          [ROUTER_PROFILE]: "routable",
          [DIRECT]: "routable",
          [API_KEY_PROFILE]: "routable",
        },
      },
      agentDir,
    );

    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter,
      snapshots: [claudeSnapshot("a1", "active")],
      now: () => NOW,
    });
    const readStore = () =>
      JSON.parse(fs.readFileSync(path.join(agentDir, "auth-profiles.json"), "utf8")) as AuthProfileStore;
    const seeded = readStore();
    seeded.accountPlace = { ...seeded.accountPlace, [A1]: "routable" };
    writeAuthStore(seeded, agentDir);

    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: [A1, DIRECT, API_KEY_PROFILE],
      strategy: { kind: "inherit" },
      placement: "spread",
    });

    const authA1 = virtualAuth(A1, "a1");
    const authDirect: ProviderAuth = {
      provider: "anthropic",
      profileId: DIRECT,
      credentialType: "oauth",
      token: "direct-oauth-token", // secret-scan-ok: inert fixture
    };
    await providerUsageOrchestrator.load({
      auths: [authA1, authDirect],
      now: NOW,
      read: async (auth) => okUsage(auth, auth.profileId === A1 ? 15 : 65),
    });

    const makePlacementDeps = (): SessionPlacementDeps => ({
      usageOf: (id, ts) => heldReadingOf(id, ts),
      profileOf: () => ({ weight: 1, stopNewAt: 90, windows: ["5h", "Week"] }),
      recent: new RecentPlacements(),
      requestRead: () => {},
    });

    const evaluate = (store: AuthProfileStore, ts: number) => ({
      order: resolveAuthProfileOrder({
        store,
        provider: "anthropic",
        modelId: "claude-opus-5-5",
        routableFor: "chat",
        now: ts,
      }),
      selected: selectAuthProfile({
        store,
        provider: "anthropic",
        modelId: "claude-opus-5-5",
        routableFor: "chat",
        now: ts,
      }),
      placed: placeSessionAccount({
        store,
        provider: "anthropic",
        poolId: DEFAULT_ACCOUNT_POOL_ID,
        now: ts,
        deps: makePlacementDeps(),
      }),
      siblings: resolvePayerAffinityProfiles({
        store,
        profileId: A1,
        provider: "anthropic",
        modelId: "claude-opus-5-5",
        includeSameConnectionSiblings: true,
        now: ts,
      }),
      bill: [A1, DIRECT, API_KEY_PROFILE].map((id) => ({
        id,
        bill: storedProfileBill(store, id, "claude-opus-5-5", "anthropic"),
        phrase: billingPhraseOfStoredProfile(store, id, "claude-opus-5-5", "anthropic"),
        resting: isAccountResting(id, "claude-opus-5-5", ts),
        cooled: isProfileInCooldown(store, id, ts),
      })),
    });

    // Baseline while router reports active with fresh 15% usage.
    const baseline = evaluate(readStore(), NOW + MINUTE);
    expect(baseline.selected.profileId).toBe(A1);
    expect(baseline.placed).toBe(A1);

    // Real sync sets display.status = sign_in_failed: must NOT touch usage reading or steer choice/order/rest/payer.
    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter,
      snapshots: [claudeSnapshot("a1", "sign_in_failed")],
      now: () => NOW + MINUTE,
    });
    expect((readStore().profiles[A1] as VirtualAccountCredential).display?.status).toBe("sign_in_failed");
    expect(evaluate(readStore(), NOW + MINUTE)).toEqual(baseline);
    expect(heldReadingOf(A1, NOW + MINUTE)?.windows[0]?.usedPercent).toBe(15);

    // Now put a real 10m 401 hold into the usage orchestrator while flagged, then clear via real sync to active.
    const tFail = NOW + 10 * MINUTE;
    await providerUsageOrchestrator.load({
      auths: [authA1, authDirect],
      now: tFail,
      awaitRefresh: true,
      read: async (auth) => (auth.profileId === A1 ? signedOutUsage(auth, tFail + 10 * MINUTE) : okUsage(auth, 65)),
    });
    expect(providerUsageOrchestrator.peekSnapshots(tFail + MINUTE).find((s) => s.profileId === A1)?.status).toBe(
      "needs-sign-in",
    );

    // Real sync clears display.status and clears the held 401 in providerUsageOrchestrator without dropping windows.
    await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter,
      snapshots: [claudeSnapshot("a1", "active")],
      now: () => tFail + MINUTE,
    });
    const clearedSnap = providerUsageOrchestrator.peekSnapshots(tFail + MINUTE).find((s) => s.profileId === A1);
    expect(clearedSnap?.status).toBe("active");
    expect(clearedSnap?.refreshIssue).toBeUndefined();
    expect(clearedSnap?.windows[0]?.usedPercent).toBe(15);

    // Trigger the single post-clear reread and verify choice, order, placement, rest, and payer match baseline.
    await providerUsageOrchestrator.load({
      auths: [authA1, authDirect],
      now: tFail + MINUTE,
      read: async (auth) => okUsage(auth, 15),
    });
    expect(evaluate(readStore(), tFail + 2 * MINUTE)).toEqual(baseline);
  });
});
