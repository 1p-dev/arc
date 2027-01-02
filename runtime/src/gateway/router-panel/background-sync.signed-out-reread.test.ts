import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { syncAdapterAccounts } from "../../agents/auth-profiles/adapter-sync.js";
import { recheckAuthSingleStoreEnabled } from "../../agents/auth-profiles/paths.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../../agents/auth-profiles/store.js";
import type { AuthProfileStore, VirtualAccountCredential } from "../../agents/auth-profiles/types.js";
import {
  isRereadingRouter,
  refreshProviderDiscovery,
  resetDiscoveryCacheForTests,
  syncRouterProviderBackground,
} from "../../agents/providers/discovery-cache.js";
import { setCatalogChangedSink } from "../../agents/providers/events.js";
import { resetRouterSyncFailuresForTests } from "../../agents/providers/router-sync-failure.js";
import {
  closeProvidersStore,
  type ProviderRecord,
  setProvidersDbPathForTests,
  upsertProvider,
} from "../../agents/providers/store.js";
import {
  clearAdapterSnapshotsForTests,
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
  type VirtualAccountAdapter,
  type VirtualAccountSnapshot,
} from "../../agents/providers/virtual-account-adapter.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import { resolvePlayerOneCanonicalAuthDir } from "../../canon/paths.js";
import { __resetPeriodicTasksForTest } from "../../infra/periodic-tasks.js";
import type { ProviderAuth } from "../../infra/provider-usage.auth.js";
import { providerUsageOrchestrator } from "../../infra/provider-usage.orchestrator.js";
import type { ProviderUsageSnapshot } from "../../infra/provider-usage.types.js";
import { startMaintenanceScheduler } from "../maintenance-scheduler.js";
import { resetRouterBackgroundSyncForTests, routerBackgroundSyncJob } from "./background-sync.js";
import { guardRouterManagementFetch, resetRouterManagementHoldsForTests } from "./management-hold.js";

const MINUTE = 60_000;
const START = Date.UTC(2026, 11, 30, 12, 0, 0);
const ROUTER_A = "cliproxy";
const ROUTER_B = "cliproxy-other";
const A1 = "anthropic:via:cliproxy:a1";
const B1 = "anthropic:via:cliproxy-other:b1";
const KEY_REF = { source: "vault" as const, provider: "player-one" as const, id: "item-cliproxy-client" };

function routerRecord(id: string, enabled = true): ProviderRecord {
  return {
    id,
    type: "cliproxy",
    baseUrl: id === ROUTER_A ? "http://127.0.0.1:8317/v1" : "http://127.0.0.1:8318/v1",
    enabled,
    discovery: true,
    position: id === ROUTER_A ? 0 : 1,
    meta: { routerPanel: { managementKeyVaultItemId: `vault-mgmt-${id}` } },
  };
}

function modelRow(id: string) {
  return {
    id,
    name: id,
    reasoning: false,
    input: ["text" as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 8_192,
  };
}

function snapshot(
  status: NonNullable<VirtualAccountSnapshot["display"]>["status"],
  observedAt: number,
): VirtualAccountSnapshot {
  return {
    provider: "anthropic",
    accountKind: "subscription",
    ref: "ref-a1",
    prefix: "a1",
    servedModels: ["claude-opus-5-5"],
    servedKinds: ["chat"],
    display: { email: "a1@example.test", plan: "max", status }, // pii-ok: fake
    label: "CLIProxyAPI",
    observedAt,
  };
}

function virtualAuth(profileId: string, routerId: string, prefix: string): ProviderAuth {
  return {
    provider: "anthropic",
    profileId,
    token: `router-client-key-${prefix}`, // secret-scan-ok: inert fixture
    viaLabel: "CLIProxyAPI",
    virtualAccount: {
      via: {
        adapter: "cliproxy",
        connectionProfileId: `${routerId}:default`,
        prefix,
        ref: `ref-${prefix}`,
        label: "CLIProxyAPI",
      },
      connectionProviderId: routerId,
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
    windows: [{ label: "5h", usedPercent }],
  };
}

describe("every-minute router reread while a router account is marked signed out", () => {
  let tmpDir: string;
  let stateDir: string;
  let authDir: string;
  let prevSingleStore: string | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    prevSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "1";
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "router-signed-out-reread-"));
    stateDir = path.join(tmpDir, "state");
    fs.mkdirSync(path.join(stateDir, "agents", "default", "agent"), { recursive: true });
    const configPath = path.join(stateDir, "1p.json");
    fs.writeFileSync(configPath, "{}\n", "utf8");
    vi.stubEnv("PLAYER_ONE_STATE_DIR", stateDir);
    vi.stubEnv("PLAYER_ONE_CONFIG_PATH", configPath);
    vi.stubEnv("HOME", tmpDir);
    vi.stubEnv("USERPROFILE", tmpDir);
    recheckAuthSingleStoreEnabled();
    authDir = resolvePlayerOneCanonicalAuthDir();
    fs.mkdirSync(authDir, { recursive: true });
    setProvidersDbPathForTests(path.join(stateDir, "providers.db"));
    setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
    upsertProvider(routerRecord(ROUTER_A), "seed");
    upsertProvider(routerRecord(ROUTER_B), "seed");
  });

  afterEach(() => {
    vi.useRealTimers();
    setCatalogChangedSink(null);
    providerUsageOrchestrator.reset();
    clearVirtualAccountAdaptersForTests();
    clearAdapterSnapshotsForTests();
    clearRuntimeAuthProfileStoreSnapshots();
    resetRouterBackgroundSyncForTests();
    resetDiscoveryCacheForTests();
    resetRouterSyncFailuresForTests();
    resetRouterManagementHoldsForTests();
    __resetPeriodicTasksForTest();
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

  function writeStore(store: AuthProfileStore): void {
    fs.writeFileSync(path.join(authDir, "auth-profiles.json"), JSON.stringify(store), "utf8");
    clearRuntimeAuthProfileStoreSnapshots();
  }

  function makeStore(
    status: "sign_in_failed" | "active" | "disabled_upstream",
    extra: Partial<AuthProfileStore> = {},
  ): AuthProfileStore {
    return {
      version: 1,
      profiles: {
        [`${ROUTER_A}:default`]: { type: "api_key", provider: ROUTER_A, keyRef: KEY_REF },
        [`${ROUTER_B}:default`]: { type: "api_key", provider: ROUTER_B, keyRef: KEY_REF },
        [A1]: {
          type: "api_key",
          provider: "anthropic",
          keyRef: KEY_REF,
          accountKind: "subscription",
          servedModels: ["claude-opus-5-5"],
          servedKinds: ["chat"],
          display: { email: "a1@example.test", plan: "max", status }, // pii-ok: fake
          via: {
            adapter: "cliproxy",
            connectionProfileId: `${ROUTER_A}:default`,
            prefix: "a1",
            ref: "ref-a1",
            label: "CLIProxyAPI",
          },
        } as VirtualAccountCredential,
        [B1]: {
          type: "api_key",
          provider: "anthropic",
          keyRef: KEY_REF,
          accountKind: "subscription",
          servedModels: ["claude-opus-5-5"],
          servedKinds: ["chat"],
          display: { email: "b1@example.test", plan: "max", status: "active" }, // pii-ok: fake
          via: {
            adapter: "cliproxy",
            connectionProfileId: `${ROUTER_B}:default`,
            prefix: "b1",
            ref: "ref-b1",
            label: "CLIProxyAPI",
          },
        } as VirtualAccountCredential,
      },
      ...extra,
    };
  }

  it("polls only the router with a signed-out account every minute, asks the AI provider nothing, reads usage once on recovery, and stops as soon as it is signed in again", async () => {
    const fetchAccountUsage = vi.fn(async () => ({ provider: "anthropic", displayName: "Claude", windows: [] }));
    const adapter: VirtualAccountAdapter = {
      id: "cliproxy",
      listAccounts: async () => [],
      nameAccounts: async () => ({ ok: true, results: [] }),
      prepareRequest: () => null,
      fetchAccountUsage,
      classifyError: () => ({
        kind: "upstream_error",
        retryable: false,
        reason: "test",
        trace: { connectionProfileId: `${ROUTER_A}:default` },
      }),
      connectionHealth: () => ({ healthy: true }),
    };
    registerVirtualAccountAdapter(adapter);
    writeStore(makeStore("sign_in_failed"));

    const routerReads: string[] = [];
    const events: string[] = [];
    setCatalogChangedSink((reason) => events.push(reason));
    let routerStatus: "sign_in_failed" | "active" = "sign_in_failed";

    const discover = {
      ollama: async () => [],
      openaiCompat: async ({ label }: { label: string }) => {
        routerReads.push(label);
        return [modelRow("claude-opus-5-5")];
      },
    };
    const syncAdapter = async (id: string) =>
      id === ROUTER_A
        ? await syncAdapterAccounts({
            provider: ROUTER_A,
            adapter,
            snapshots: [snapshot(routerStatus, Date.now())],
            now: () => Date.now(),
          })
        : undefined;

    // Warm the discovery cache once and advance past the initial 10m rereadUntil window.
    await refreshProviderDiscovery({
      discover,
      providers: [routerRecord(ROUTER_A), routerRecord(ROUTER_B)],
      syncAdapter,
      now: Date.now(),
    });
    vi.advanceTimersByTime(11 * MINUTE);
    routerReads.length = 0;
    events.length = 0;

    // Seed held usage windows for a1 and b1 so we can verify exactly one reread on recovery.
    const authA1 = virtualAuth(A1, ROUTER_A, "a1");
    const authB1 = virtualAuth(B1, ROUTER_B, "b1");
    await providerUsageOrchestrator.load({
      auths: [authA1, authB1],
      now: Date.now(),
      read: async (auth) => okUsage(auth, 20),
    });
    const usageRead = vi.fn(async (auth: ProviderAuth) => okUsage(auth, 15));

    const scheduler = startMaintenanceScheduler({
      jobs: [
        routerBackgroundSyncJob({
          syncRouter: (id) =>
            syncRouterProviderBackground(id, {
              discover,
              providers: [routerRecord(ROUTER_A), routerRecord(ROUTER_B)],
              syncAdapter,
              now: Date.now(),
            }),
        }),
      ],
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });

    try {
      // Minutes 1-3: only ROUTER_A is polled every minute; ROUTER_B stays on 10m cadence; AI provider asked nothing.
      await vi.advanceTimersByTimeAsync(3.5 * MINUTE);
      expect(routerReads).toEqual([ROUTER_A, ROUTER_A, ROUTER_A]);
      expect(fetchAccountUsage).not.toHaveBeenCalled();
      expect(events).toEqual([]);
      await providerUsageOrchestrator.load({ auths: [authA1, authB1], now: Date.now(), read: usageRead });
      expect(usageRead).not.toHaveBeenCalled();

      // Account signs in again at the router: next minute tick clears the flag and triggers one usage reread.
      routerStatus = "active";
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(routerReads).toEqual([ROUTER_A, ROUTER_A, ROUTER_A, ROUTER_A]);
      await vi.waitFor(() => expect(events).toContain("router.signInCleared"), { timeout: 5000 });
      await providerUsageOrchestrator.load({ auths: [authA1, authB1], now: Date.now(), read: usageRead });
      expect(usageRead.mock.calls.map(([auth]) => auth.profileId)).toEqual([A1]);

      // Stop test (signed in again): minutes 5-9 perform ZERO router reads until the 10-minute tick.
      expect(isRereadingRouter(ROUTER_A, Date.now())).toBe(false);
      routerReads.length = 0;
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      expect(routerReads).toEqual([]);
    } finally {
      await scheduler.stop();
    }
  });

  it("stops every-minute polling immediately when the signed-out account is switched off, paused, removed, or the router management key is held", async () => {
    let holdUntil: number | undefined;
    const adapter: VirtualAccountAdapter = {
      id: "cliproxy",
      listAccounts: async () => [],
      nameAccounts: async () => ({ ok: true, results: [] }),
      prepareRequest: () => null,
      fetchAccountUsage: async () => ({ provider: "anthropic", displayName: "Claude", windows: [] }),
      classifyError: () => ({
        kind: "upstream_error",
        retryable: false,
        reason: "test",
        trace: { connectionProfileId: `${ROUTER_A}:default` },
      }),
      connectionHealth: () => ({ healthy: true }),
      managementHold: (_connId, now = Date.now()) =>
        holdUntil !== undefined && holdUntil > now ? { until: holdUntil } : undefined,
    };
    registerVirtualAccountAdapter(adapter);

    // Active signed-out account keeps the reread window open.
    writeStore(makeStore("sign_in_failed"));
    expect(isRereadingRouter(ROUTER_A, START)).toBe(true);
    expect(isRereadingRouter(ROUTER_B, START)).toBe(false);

    // Switching off "Use in Arc" stops the job immediately across subsequent minute ticks.
    const routerReads: string[] = [];
    const scheduler = startMaintenanceScheduler({
      jobs: [
        routerBackgroundSyncJob({
          syncRouter: async (id) => {
            routerReads.push(id);
            return { read: "ok" };
          },
        }),
      ],
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });
    try {
      await vi.advanceTimersByTimeAsync(1.5 * MINUTE);
      expect(routerReads).toEqual([ROUTER_A]);

      writeStore(
        makeStore("sign_in_failed", {
          arcUse: { [A1]: { allowed: false, by: "operator", at: "2026-12-30T12:01:00Z" } },
        }),
      );
      expect(isRereadingRouter(ROUTER_A, Date.now())).toBe(false);
      routerReads.length = 0;
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      expect(routerReads).toEqual([]);
    } finally {
      await scheduler.stop();
    }

    // Operator Turn off stops polling.
    writeStore(
      makeStore("sign_in_failed", {
        operatorDisabled: { [A1]: { setAt: START, until: START + 60 * MINUTE } },
      }),
    );
    expect(isRereadingRouter(ROUTER_A, START + MINUTE)).toBe(false);

    // Paused in router stops polling.
    writeStore(makeStore("disabled_upstream"));
    expect(isRereadingRouter(ROUTER_A, START + MINUTE)).toBe(false);

    // Removed from store stops polling.
    const removed = makeStore("sign_in_failed");
    delete removed.profiles[A1];
    writeStore(removed);
    expect(isRereadingRouter(ROUTER_A, START + MINUTE)).toBe(false);

    // Upstream provider switched off stops polling.
    writeStore(makeStore("sign_in_failed"));
    upsertProvider({ id: "anthropic", type: "anthropic", enabled: false, discovery: false }, "operator");
    expect(isRereadingRouter(ROUTER_A, START + MINUTE)).toBe(false);
    upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
    expect(isRereadingRouter(ROUTER_A, START + MINUTE)).toBe(true);

    // Refused management key hold stops polling until the hold expires.
    holdUntil = START + 30 * MINUTE;
    expect(isRereadingRouter(ROUTER_A, START + MINUTE)).toBe(false);
    expect(isRereadingRouter(ROUTER_A, START + 31 * MINUTE)).toBe(true);
  });

  it("stops every-minute polling when key_refused is recorded after a management-key refusal even with no adapter.managementHold", async () => {
    const listAccounts = vi.fn(async () => []);
    const adapter: VirtualAccountAdapter = {
      id: "cliproxy",
      listAccounts,
      nameAccounts: async () => ({ ok: true, results: [] }),
      prepareRequest: () => null,
      fetchAccountUsage: async () => ({ provider: "anthropic", displayName: "Claude", windows: [] }),
      classifyError: () => ({
        kind: "upstream_error",
        retryable: false,
        reason: "test",
        trace: { connectionProfileId: `${ROUTER_A}:default` },
      }),
      connectionHealth: () => ({ healthy: true }),
      // Deliberately omit managementHold: simulates refusal happening first on a panel version check / client-key call.
    };
    registerVirtualAccountAdapter(adapter);
    writeStore(makeStore("sign_in_failed"));
    expect(isRereadingRouter(ROUTER_A, START)).toBe(true);

    // A panel call hits 401 first and arms management-hold; next syncAdapterAccounts records key_refused without calling listAccounts.
    const refusedKey = "inert-wrong-mgmt-key"; // secret-scan-ok: inert fixture
    const panelGuard = guardRouterManagementFetch({
      provider: ROUTER_A,
      managementKey: refusedKey,
      fetchFn: async () => new Response("unauthorized", { status: 401 }),
      now: () => START,
    });
    await panelGuard.fetchFn("http://127.0.0.1:8317/v0/management/version");

    const syncRes = await syncAdapterAccounts({
      provider: ROUTER_A,
      adapter,
      resolveManagementKey: async () => ({ ok: true, secret: refusedKey, routerRoot: "http://127.0.0.1:8317" }),
      now: () => START + 1_000,
    });
    expect(syncRes).toBeUndefined();
    expect(listAccounts).not.toHaveBeenCalled();

    // Recorded key_refused stops the every-minute reread immediately, even without adapter.managementHold.
    expect(isRereadingRouter(ROUTER_A, START + MINUTE)).toBe(false);
    const routerReads: string[] = [];
    const scheduler = startMaintenanceScheduler({
      jobs: [
        routerBackgroundSyncJob({
          syncRouter: async (id) => {
            routerReads.push(id);
            return { read: "ok" };
          },
        }),
      ],
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });
    try {
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      expect(routerReads).toEqual([]);
    } finally {
      await scheduler.stop();
    }

    // Linking a new management key (different vault item id) resumes rereading.
    upsertProvider(
      {
        ...routerRecord(ROUTER_A),
        meta: { routerPanel: { managementKeyVaultItemId: "vault-mgmt-cliproxy-new" } },
      },
      "operator",
    );
    expect(isRereadingRouter(ROUTER_A, START + 6 * MINUTE)).toBe(true);
  });
});
