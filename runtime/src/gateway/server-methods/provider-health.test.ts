import net from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import {
  __testing as usageTesting,
  markProfileUsageCooldown,
  recordProfileModelCooldown,
} from "../../agents/auth-profiles/usage.js";
import { reconcileProviderUsageCooldowns } from "../../agents/cooldown/reconcile.js";
import { buildProviderHealthSnapshot, providerHealthHandlers, type LocalRouterHealthCheck } from "./provider-health.js";

const mocks = vi.hoisted(() => ({
  loadAuthProfileStoreForRuntime: vi.fn<() => AuthProfileStore>(),
  probeProviderAccount: vi.fn(),
  listDiscoverableProviderSnapshots: vi.fn<
    () => Array<{
      id: string;
      type: string;
      baseUrl?: string;
      enabled: boolean;
      discovery: boolean;
      discoveredModelCount: number;
    }>
  >(() => []),
  listHostApps: vi.fn<
    () => Promise<
      Array<{
        id: string;
        name?: string;
        permanent: boolean;
        app: { argv: string[]; port?: number; autostart: boolean };
        appState?: { status: "starting" | "running" | "crashed" | "failed" | "stopped"; lastError?: string };
      }>
    >
  >(async () => []),
}));

vi.mock("../../agents/auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/store.js")>()),
  loadAuthProfileStoreForRuntime: mocks.loadAuthProfileStoreForRuntime,
}));

vi.mock("../../agents/providers/account-probe.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/providers/account-probe.js")>()),
  probeProviderAccount: mocks.probeProviderAccount,
}));

vi.mock("../../agents/providers/discovery-cache.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/providers/discovery-cache.js")>()),
  listDiscoverableProviderSnapshots: () => mocks.listDiscoverableProviderSnapshots(),
}));

vi.mock("../../agents/tools/host-site.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/tools/host-site.js")>()),
  listHostApps: () => mocks.listHostApps(),
}));

const NOW = Date.now();

function store(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "zai:default": {
        type: "api_key",
        provider: "zai",
        key: "test",
        metadata: { displayName: "Primary Z.AI" },
      },
      "openai-codex:default": {
        type: "oauth",
        provider: "openai-codex",
        access: "test",
        refresh: "test",
        expires: NOW + 60_000,
      },
      "anthropic:old": { type: "api_key", provider: "anthropic", key: "test" },
      "google:default": { type: "api_key", provider: "google", key: "test" },
    },
    usageStats: {
      "zai:default": {
        disabledUntil: NOW + 60_000,
        disabledReason: "billing",
        failureCounts: { billing: 1 },
        lastFailureAt: NOW - 1_000,
      },
      "openai-codex:default": {
        cooldownUntil: NOW + 30_000,
        failureCounts: { auth: 1 },
      },
      "anthropic:old": {
        disabledUntil: NOW - 1,
        disabledReason: "billing",
      },
    },
  };
}

type Result = { ok: boolean; payload?: unknown; error?: { message?: string } };

async function invoke(method: "providers.health" | "providers.probe", params = {}) {
  let result: Result | undefined;
  const handler = providerHealthHandlers[method];
  await handler({
    params,
    respond: (ok: boolean, payload?: unknown, error?: unknown) => {
      result = { ok, payload, error } as Result;
    },
  } as never);
  if (!result) {
    throw new Error("handler did not respond");
  }
  return result;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.loadAuthProfileStoreForRuntime.mockReturnValue(store());
  mocks.listDiscoverableProviderSnapshots.mockReturnValue([]);
  mocks.listHostApps.mockResolvedValue([]);
});

describe("provider health RPC", () => {
  it("projects active router state and filters expired windows", () => {
    const snapshot = buildProviderHealthSnapshot(store(), NOW);
    expect(snapshot.issues).toHaveLength(2);
    expect(snapshot.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ profileId: "zai:default", reason: "billing" }),
        expect.objectContaining({ profileId: "openai-codex:default", reason: "auth" }),
      ]),
    );
    expect(snapshot.issues.find((issue) => issue.profileId === "zai:default")).toMatchObject({
      title: "Z.AI balance exhausted",
      action: "add_credits",
      source: "disabled",
      label: "Primary Z.AI",
    });
  });

  it("serves the health snapshot without calling a provider", async () => {
    const result = await invoke("providers.health");
    expect(result.ok).toBe(true);
    expect((result.payload as { issues: unknown[] }).issues).toHaveLength(2);
    expect(mocks.probeProviderAccount).not.toHaveBeenCalled();
  });

  it.each([
    "anthropic",
    "github-copilot",
    "google-gemini-cli",
    "kimi",
    "kimi-code",
    "kimi-coding",
    "minimax-portal",
    "openai-codex",
    "openrouter",
    "radius",
    "xai",
    "qwen-portal",
    "chutes",
    "operator-plugin-oauth",
  ])("projects an expired terminal %s OAuth profile as permanently signed out", (provider) => {
    const profileId = `${provider}:expired`;
    const snapshot = buildProviderHealthSnapshot(
      {
        version: 1,
        profiles: {
          [profileId]: {
            type: "oauth",
            provider,
            access: "expired-access",
            refresh: "dead-refresh",
            expires: NOW - 1,
          },
        },
        usageStats: {
          [profileId]: {
            oauthRefreshFailure: {
              credentialHash: "fingerprint",
              kind: "terminal",
              attemptCount: 1,
              failedAt: NOW - 500,
            },
          },
        },
      },
      NOW,
    );

    expect(snapshot.issues).toEqual([
      expect.objectContaining({
        profileId,
        provider,
        credentialType: "oauth",
        reason: "auth_permanent",
        source: "oauth_refresh",
        action: "reconnect",
        lastFailureAt: NOW - 500,
      }),
    ]);
    expect(snapshot.issues[0]).not.toHaveProperty("until");
  });

  describe("the account a signed-out notice names (2026-09-15)", () => {
    function deadXai(overrides: {
      displayName?: string;
      email?: string;
      code?: "refresh_not_supported";
    }): AuthProfileStore {
      return {
        version: 1,
        profiles: {
          "xai:default": {
            type: "oauth",
            provider: "xai",
            access: "expired-access",
            refresh: "dead-refresh",
            expires: NOW - 1,
            ...(overrides.displayName ? { metadata: { displayName: overrides.displayName } } : {}),
          },
        },
        ...(overrides.email ? { accounts: { "xai:default": { email: overrides.email } } } : {}),
        usageStats: {
          "xai:default": {
            oauthRefreshFailure: {
              credentialHash: "fingerprint",
              kind: "terminal",
              attemptCount: 1,
              failedAt: NOW - 500,
              ...(overrides.code ? { code: overrides.code } : {}),
            },
          },
        },
      } as AuthProfileStore;
    }

    it("carries the provider AND the account, never the profile id alone", () => {
      // The report: the dashboard said "default" could not log in. It was xAI,
      // a provider with no usage reader to name it anywhere else on the page.
      const issue = buildProviderHealthSnapshot(deadXai({}), NOW).issues[0];
      expect(issue.accountSubject).toBe("xAI (default)");
      expect(issue.label).toBe("default");
      expect(issue.provider).toBe("xai");
    });

    it("prefers the operator's account name, then the sign-in email", () => {
      expect(buildProviderHealthSnapshot(deadXai({ email: "d4@example.com" }), NOW).issues[0]).toMatchObject({
        accountSubject: "xAI (d4@example.com)",
        label: "d4@example.com",
      });
      expect(
        buildProviderHealthSnapshot(deadXai({ displayName: "Grok work", email: "d4@example.com" }), NOW).issues[0],
      ).toMatchObject({ accountSubject: "xAI (Grok work)", label: "Grok work" });
    });

    it("says why, in consumer words, never as a code", () => {
      expect(buildProviderHealthSnapshot(deadXai({ code: "refresh_not_supported" }), NOW).issues[0].refreshReason).toBe(
        "this sign-in cannot refresh itself",
      );
      // No structured code survives most exchanges (the persisted code is
      // narrowed to refresh_not_supported), and the state is still terminal:
      // say what terminal means rather than showing a blank or a shrug.
      expect(buildProviderHealthSnapshot(deadXai({}), NOW).issues[0].refreshReason).toBe(
        "the provider refused its stored sign-in",
      );
    });

    it("leaves the reason off an issue that is not a refresh failure", () => {
      const issue = buildProviderHealthSnapshot(store(), NOW).issues.find(
        (candidate) => candidate.profileId === "zai:default",
      );
      expect(issue?.refreshReason).toBeUndefined();
      expect(issue?.accountSubject).toBe("z.ai (Primary Z.AI)");
    });
  });

  it.each([
    ["terminal failure while access remains valid", "terminal", NOW + 60_000],
    ["transient failure after access expires", "transient", NOW - 1],
  ] as const)("does not sign out a profile for a %s", (_label, kind, expires) => {
    const profileId = "custom-oauth:account";
    const snapshot = buildProviderHealthSnapshot(
      {
        version: 1,
        profiles: {
          [profileId]: {
            type: "oauth",
            provider: "custom-oauth",
            access: "access",
            refresh: "refresh",
            expires,
          },
        },
        usageStats: {
          [profileId]: {
            oauthRefreshFailure: {
              credentialHash: "fingerprint",
              kind,
              attemptCount: 1,
              failedAt: NOW - 500,
              ...(kind === "transient" ? { retryAt: NOW + 60_000 } : {}),
            },
          },
        },
      },
      NOW,
    );

    expect(snapshot.issues).toEqual([]);
  });

  it("projects an expired durable in-flight checkpoint as signed out", () => {
    const profileId = "custom-oauth:account";
    const snapshot = buildProviderHealthSnapshot(
      {
        version: 1,
        profiles: {
          [profileId]: {
            type: "oauth",
            provider: "custom-oauth",
            access: "expired-access",
            refresh: "refresh",
            expires: NOW - 1,
          },
        },
        usageStats: {
          [profileId]: {
            oauthRefreshFailure: {
              credentialHash: "fingerprint",
              kind: "in_flight",
              attemptId: "orphaned-attempt",
              attemptCount: 1,
              failedAt: NOW - 500,
            },
          },
        },
      },
      NOW,
    );

    expect(snapshot.issues).toEqual([
      expect.objectContaining({
        profileId,
        reason: "auth_permanent",
        source: "oauth_refresh",
        stateReason: "in_flight",
        action: "reconnect",
      }),
    ]);
  });

  it("returns a structured probe issue from the canonical reason", async () => {
    mocks.probeProviderAccount.mockResolvedValue({
      provider: "zai",
      model: "zai/glm-5.2",
      profileId: "zai:default",
      status: "billing",
      reason: "billing",
      error: "429 Insufficient balance. Please recharge.",
      latencyMs: 10,
    });
    const result = await invoke("providers.probe", {
      provider: "zai",
      model: "zai/glm-5.2",
      profileId: "zai:default",
    });
    expect(result.ok).toBe(true);
    expect(mocks.probeProviderAccount).toHaveBeenCalledWith(expect.objectContaining({ maxTokens: 16 }));
    expect((result.payload as { result: { issue: ProviderIssueLike } }).result.issue).toMatchObject({
      reason: "billing",
      title: "Z.AI balance exhausted",
      action: "add_credits",
    });
  });

  it("rejects a profile from another provider", async () => {
    const result = await invoke("providers.probe", {
      provider: "zai",
      model: "zai/glm-5.2",
      profileId: "openai-codex:default",
    });
    expect(result.ok).toBe(false);
    expect(result.error?.message).toMatch(/does not belong/);
    expect(mocks.probeProviderAccount).not.toHaveBeenCalled();
  });

  it("accepts the shared Google AI Studio provider aliases but not Vertex", async () => {
    mocks.probeProviderAccount.mockResolvedValue({
      provider: "gemini",
      model: "gemini/gemini-test",
      profileId: "google:default",
      status: "ok",
      latencyMs: 10,
    });

    const aliasResult = await invoke("providers.probe", {
      provider: "google",
      model: "gemini/gemini-test",
      profileId: "google:default",
    });
    expect(aliasResult.ok).toBe(true);
    expect(mocks.probeProviderAccount).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "gemini",
        profileId: "google:default",
      }),
    );

    mocks.probeProviderAccount.mockClear();
    const vertexResult = await invoke("providers.probe", {
      provider: "google-vertex",
      model: "gemini/gemini-test",
      profileId: "google:default",
    });
    expect(vertexResult.ok).toBe(false);
    expect(mocks.probeProviderAccount).not.toHaveBeenCalled();
  });
});

type ProviderIssueLike = { reason: string; title: string; action: string };

describe("fault injection on the health surface", () => {
  function fault(overrides: Partial<import("../../faults/injection-store.js").FaultRecord> = {}) {
    return {
      id: "fault-1",
      entity: { kind: "account" as const, profileId: "zai:default" },
      state: "auth",
      reasonVerdict: "auth" as const,
      reason: "drill S-A",
      requestedBy: "device-abc",
      createdAt: NOW - 1_000,
      expiresAt: NOW + 60_000,
      ...overrides,
    };
  }

  it("projects an account fault as an issue with source fault_injection", () => {
    const snapshot = buildProviderHealthSnapshot(store(), NOW, [fault()]);
    const issue = snapshot.issues.find((entry) => entry.source === "fault_injection");
    expect(issue).toBeTruthy();
    expect(issue?.profileId).toBe("zai:default");
    expect(issue?.until).toBe(NOW + 60_000);
    expect(issue?.stateReason).toBe("injected:auth");
  });

  it("lists every active fault at top level, without the requester", () => {
    const snapshot = buildProviderHealthSnapshot(store(), NOW, [
      fault(),
      fault({ id: "fault-2", entity: { kind: "provider", provider: "anthropic" } }),
    ]);
    expect(snapshot.faults).toHaveLength(2);
    for (const entry of snapshot.faults) {
      expect(entry).not.toHaveProperty("requestedBy");
    }
    // The provider-level fault has no account row to attach an issue to.
    expect(snapshot.issues.filter((entry) => entry.source === "fault_injection")).toHaveLength(1);
  });

  it("drops an expired fault entirely", () => {
    const snapshot = buildProviderHealthSnapshot(store(), NOW, [fault({ expiresAt: NOW - 1 })]);
    expect(snapshot.faults).toHaveLength(0);
    expect(snapshot.issues.every((entry) => entry.source !== "fault_injection")).toBe(true);
  });

  it("keeps the snapshot shape stable when no faults are passed", () => {
    const snapshot = buildProviderHealthSnapshot(store(), NOW);
    expect(snapshot.faults).toEqual([]);
  });
});

describe("local router health projection", () => {
  const openServers: net.Server[] = [];

  afterEach(async () => {
    while (openServers.length > 0) {
      const srv = openServers.pop()!;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  function routerStore(): AuthProfileStore {
    return {
      version: 1,
      profiles: {
        "cliproxy:a1": {
          type: "api_key",
          provider: "cliproxy",
          key: "derived-key",
          metadata: {
            routerDerivedFrom: "cliproxy:default",
            routerPrefix: "a1",
          },
        },
        "cliproxy:default": {
          type: "api_key",
          provider: "cliproxy",
          key: "router-key",
        },
      },
      usageStats: {},
    };
  }

  it("emits no issue when the local router is reachable", () => {
    const checks: LocalRouterHealthCheck[] = [
      {
        providerId: "cliproxy",
        baseUrl: "http://127.0.0.1:8317/v1",
        port: 8317,
        reachable: true,
      },
    ];
    const snapshot = buildProviderHealthSnapshot(routerStore(), NOW, [], checks);
    expect(snapshot.issues).toEqual([]);
  });

  it("emits byte-exact stopped copy attached to the primary router profile, skipping derived accounts", () => {
    const checks: LocalRouterHealthCheck[] = [
      {
        providerId: "cliproxy",
        baseUrl: "http://127.0.0.1:8317/v1",
        port: 8317,
        reachable: false,
        appId: "app-1",
        appName: "cliproxyapi-local",
        appStatus: "stopped",
      },
    ];
    const snapshot = buildProviderHealthSnapshot(routerStore(), NOW, [], checks);
    expect(snapshot.issues).toHaveLength(1);
    expect(snapshot.issues[0]).toMatchObject({
      profileId: "cliproxy:default",
      provider: "cliproxy",
      source: "local_router",
      reason: "timeout",
      severity: "error",
      action: "review_setup",
      actionLabel: "Review provider setup",
      attention: true,
      stateReason: "local_router_stopped",
      title: "Cliproxy local router is stopped",
      message: "The local router at 127.0.0.1:8317 is stopped. Start it again from Hosting, or check its setup.",
      detail: "Local router cliproxyapi-local is stopped (port 8317 is not listening).",
    });
  });

  it("emits byte-exact failed and crashed copy with lastError fallback", () => {
    const failedWithError: LocalRouterHealthCheck = {
      providerId: "cliproxy",
      baseUrl: "http://127.0.0.1:8317/v1",
      port: 8317,
      reachable: false,
      appId: "app-1",
      appName: "cliproxyapi-local",
      appStatus: "failed",
      lastError: "gave up after 5 rapid crashes within the window",
    };
    const failedSnap = buildProviderHealthSnapshot(routerStore(), NOW, [], [failedWithError]);
    expect(failedSnap.issues[0]).toMatchObject({
      profileId: "cliproxy:default",
      source: "local_router",
      reason: "timeout",
      severity: "error",
      action: "review_setup",
      actionLabel: "Review provider setup",
      attention: true,
      stateReason: "local_router_failed",
      title: "Cliproxy local router is down",
      message:
        "The local router at 127.0.0.1:8317 stopped responding (failed). Check its logs in Hosting, or restart it.",
      detail: "gave up after 5 rapid crashes within the window",
    });

    const crashedNoError: LocalRouterHealthCheck = {
      providerId: "cliproxy",
      baseUrl: "http://127.0.0.1:8317/v1",
      port: 8317,
      reachable: false,
      appId: "app-1",
      appName: "cliproxyapi-local",
      appStatus: "crashed",
    };
    const crashedSnap = buildProviderHealthSnapshot(routerStore(), NOW, [], [crashedNoError]);
    expect(crashedSnap.issues[0]).toMatchObject({
      stateReason: "local_router_crashed",
      title: "Cliproxy local router is down",
      message:
        "The local router at 127.0.0.1:8317 stopped responding (crashed). Check its logs in Hosting, or restart it.",
      detail: "Local router cliproxyapi-local is crashed (port 8317 is not listening).",
    });
  });

  it("emits byte-exact unreachable copy for unmanaged or keyless local routers", () => {
    const emptyStore: AuthProfileStore = { version: 1, profiles: {}, usageStats: {} };
    const checks: LocalRouterHealthCheck[] = [
      {
        providerId: "cliproxy",
        baseUrl: "http://127.0.0.1:8317/v1",
        port: 8317,
        reachable: false,
      },
    ];
    const snapshot = buildProviderHealthSnapshot(emptyStore, NOW, [], checks);
    expect(snapshot.issues).toHaveLength(1);
    expect(snapshot.issues[0]).toMatchObject({
      profileId: "cliproxy:router",
      provider: "cliproxy",
      source: "local_router",
      reason: "timeout",
      severity: "error",
      action: "review_setup",
      actionLabel: "Review provider setup",
      attention: true,
      stateReason: "local_router_unreachable",
      title: "Cliproxy local router is unreachable",
      message: "Could not connect to the local router at 127.0.0.1:8317. Check that it is running.",
      detail: "Connection refused on 127.0.0.1:8317.",
    });
  });

  it("checks live loopback reachability in providers.health RPC and reports closed vs open ports", async () => {
    const closedSrv = net.createServer();
    await new Promise<void>((resolve) => closedSrv.listen(0, "127.0.0.1", resolve));
    const closedPort = (closedSrv.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => closedSrv.close(() => resolve()));

    mocks.loadAuthProfileStoreForRuntime.mockReturnValue(routerStore());
    mocks.listDiscoverableProviderSnapshots.mockReturnValue([
      {
        id: "cliproxy",
        type: "cliproxy",
        baseUrl: `http://127.0.0.1:${closedPort}/v1`,
        enabled: true,
        discovery: true,
        discoveredModelCount: 0,
      },
    ]);
    mocks.listHostApps.mockResolvedValue([
      {
        id: "router-mount",
        name: "cliproxyapi-local",
        permanent: true,
        app: { argv: ["/opt/bin/cli-proxy-api", "-config", "config.yaml"], autostart: true },
        appState: { status: "failed", lastError: "gave up after 5 rapid crashes within the window" },
      },
    ]);

    const downRes = await invoke("providers.health");
    expect(downRes.ok).toBe(true);
    const downIssues = (downRes.payload as { issues: Array<Record<string, unknown>> }).issues;
    expect(downIssues).toHaveLength(1);
    expect(downIssues[0]).toMatchObject({
      profileId: "cliproxy:default",
      source: "local_router",
      stateReason: "local_router_failed",
      title: "Cliproxy local router is down",
    });

    // Now bind the port: providers.health must report zero issues and skip listHostApps.
    mocks.listHostApps.mockClear();
    const openSrv = net.createServer();
    await new Promise<void>((resolve) => openSrv.listen(closedPort, "127.0.0.1", resolve));
    openServers.push(openSrv);

    const upRes = await invoke("providers.health");
    expect(upRes.ok).toBe(true);
    expect((upRes.payload as { issues: unknown[] }).issues).toEqual([]);
    expect(mocks.listHostApps).not.toHaveBeenCalled();
  });

  describe('attention card "since" timestamp on repeated limits (T-1214)', () => {
    afterEach(() => {
      usageTesting.setDepsForTest(null);
    });

    it("reports the current limit start on a second 429 eleven days after the first and clears after reset", async () => {
      const profileId = "openai-codex:via:cliproxy:a6";
      const day1 = Date.parse("2026-12-03T22:57:41Z");
      const day1Reset = Date.parse("2026-12-04T03:57:41Z");
      const day12Failure = Date.parse("2026-12-14T13:21:26Z");
      const day12Meter = Date.parse("2026-12-14T13:21:30Z");
      const day12Reset = Date.parse("2026-12-14T17:00:50Z");

      const store: AuthProfileStore = {
        version: 1,
        profiles: {
          [profileId]: {
            type: "api_key",
            provider: "openai-codex",
            key: "router-key", // secret-scan-ok: inert test fixture
            accountKind: "subscription",
            servedModels: ["gpt-6.3-astra"],
            servedKinds: ["chat"],
            via: {
              adapter: "cliproxy",
              connectionProfileId: "cliproxy:default",
              prefix: "a6",
              ref: "a6-ref",
              label: "CLIProxyAPI",
            },
          },
        },
        usageStats: {
          [profileId]: {
            lastFailureAt: day1,
            usageCooldownUntil: day1Reset,
            usageCooldownReason: "5h-limit",
            usageCooldownStartedAt: day1,
          },
        },
      };
      usageTesting.setDepsForTest({
        updateAuthProfileStoreWithLock: async ({ updater }) => (updater(store) ? store : null),
      });
      mocks.loadAuthProfileStoreForRuntime.mockReturnValue(store);

      // Day 1 reset clears the health issue automatically.
      expect(buildProviderHealthSnapshot(store, day1Reset + 1_000).issues).toEqual([]);

      // Eleven days later: virtual-account 429 followed by a 100% 5h meter reconcile.
      await recordProfileModelCooldown({
        store,
        profileId,
        modelId: "gpt-6.3-astra",
        until: day12Reset,
        reason: "model_cooldown",
        now: day12Failure,
      });
      await reconcileProviderUsageCooldowns(
        {
          updatedAt: day12Meter,
          providers: [
            {
              provider: "openai-codex",
              displayName: "ChatGPT",
              profileId,
              windows: [{ label: "5h", usedPercent: 100, resetAt: day12Reset }],
              observedAt: day12Meter,
              lastSuccessAt: day12Meter,
            },
          ],
        },
        day12Meter,
      );

      // Health issue ("since") reflects the 14 Dec limit start, NOT 3 Dec.
      const duringLimit = buildProviderHealthSnapshot(store, day12Meter + 60_000);
      expect(duringLimit.issues).toHaveLength(1);
      expect(duringLimit.issues[0]).toMatchObject({
        profileId,
        source: "usage_cooldown",
        until: day12Reset,
        lastFailureAt: day12Meter,
      });
      expect(store.usageStats?.[profileId]?.lastFailureAt).toBe(day12Failure);

      // After the reset time, the attention card clears itself as before.
      expect(buildProviderHealthSnapshot(store, day12Reset + 1_000).issues).toEqual([]);

      // An early-reset reconcile strictly after day12Failure also clears the card.
      const earlyResetAt = day12Meter + 30 * 60_000;
      const cleared = await reconcileProviderUsageCooldowns(
        {
          updatedAt: earlyResetAt,
          providers: [
            {
              provider: "openai-codex",
              displayName: "ChatGPT",
              profileId,
              windows: [{ label: "5h", usedPercent: 0, resetAt: day12Reset + 5 * 60 * 60_000 }],
              observedAt: earlyResetAt,
              lastSuccessAt: earlyResetAt,
            },
          ],
        },
        earlyResetAt,
      );
      expect(cleared).toEqual([profileId]);
      expect(buildProviderHealthSnapshot(store, earlyResetAt).issues).toEqual([]);
    });

    it("uses usageCooldownStartedAt even when a meter-only cooldown leaves lastFailureAt stale or absent", async () => {
      const profileId = "anthropic:via:cliproxy:a8";
      const day1 = Date.parse("2026-12-03T22:57:41Z");
      const day12 = Date.parse("2026-12-14T14:00:00Z");
      const resetAt = Date.parse("2026-12-14T19:00:00Z");
      const store: AuthProfileStore = {
        version: 1,
        profiles: {
          [profileId]: { type: "api_key", provider: "anthropic", key: "router-key" }, // secret-scan-ok: inert test fixture
        },
        usageStats: {
          [profileId]: {
            lastFailureAt: day1,
          },
        },
      };
      usageTesting.setDepsForTest({
        updateAuthProfileStoreWithLock: async ({ updater }) => (updater(store) ? store : null),
      });

      await markProfileUsageCooldown({
        store,
        profileId,
        until: resetAt,
        reason: "weekly-limit",
        now: day12,
      });

      const snapshot = buildProviderHealthSnapshot(store, day12 + 1_000);
      expect(snapshot.issues).toHaveLength(1);
      expect(snapshot.issues[0]?.lastFailureAt).toBe(day12);
      // Meter-only mark did not disturb lastFailureAt.
      expect(store.usageStats?.[profileId]?.lastFailureAt).toBe(day1);
    });
  });
});
