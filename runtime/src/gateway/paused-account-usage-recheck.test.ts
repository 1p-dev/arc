import { afterEach, describe, expect, it, vi } from "vitest";
import * as storeModule from "../agents/auth-profiles/store.js";
import type { AuthProfileStore, ProfileUsageStats, VirtualAccountCredential } from "../agents/auth-profiles/types.js";
import { __testing as usageTesting } from "../agents/auth-profiles/usage.js";
import { type CooldownEvent, setCooldownEventSink } from "../agents/cooldown/events.js";
import { reconcileProviderUsageCooldowns } from "../agents/cooldown/reconcile.js";
import { __resetPeriodicTasksForTest } from "../infra/periodic-tasks.js";
import { ProviderUsageOrchestrator } from "../infra/provider-usage.orchestrator.js";
import type { ProviderUsageSnapshot, UsageSummary } from "../infra/provider-usage.types.js";
import { startMaintenanceScheduler } from "./maintenance-scheduler.js";
import {
  computePauseRecheckBackoffMs,
  LONG_PAUSE_MIN_REMAINING_MS,
  PAUSE_RECHECK_BASE_BACKOFF_MS,
  PAUSE_RECHECK_MAX_BACKOFF_MS,
  PAUSED_ACCOUNT_USAGE_RECHECK_CEILING_MS,
  PAUSED_ACCOUNT_USAGE_RECHECK_INTERVAL_MS,
  PAUSED_ACCOUNT_USAGE_RECHECK_JOB,
  pausedAccountUsageRecheckJob,
  resetPausedAccountUsageRecheckForTests,
  runPausedAccountUsageRecheck,
  selectLongPausedAccounts,
  type PauseRecheckState,
} from "./paused-account-usage-recheck.js";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const BASE_NOW = Date.UTC(2026, 11, 26, 0, 0, 0);
const LONG_UNTIL = BASE_NOW + 5 * HOUR_MS;

function makeVirtualAccount(
  provider: string,
  prefix: string,
  overrides: Partial<VirtualAccountCredential> = {},
): VirtualAccountCredential {
  return {
    type: "api_key",
    provider,
    key: "router-client-fixture", // secret-scan-ok: inert fixture
    accountKind: "subscription",
    servedModels: ["claude-sonnet-5-5"],
    servedKinds: ["chat"],
    via: {
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:default",
      prefix,
      ref: `ref-${prefix}`,
      label: "CLIProxyAPI",
    },
    ...overrides,
  };
}

function makeStore(
  profiles: AuthProfileStore["profiles"],
  usageStats?: Record<string, ProfileUsageStats>,
  extra?: Partial<AuthProfileStore>,
): AuthProfileStore {
  return {
    version: 1,
    ...extra,
    profiles,
    ...(usageStats ? { usageStats } : {}),
  };
}

function makeSnapshot(params: {
  provider: string;
  profileId: string;
  usedPercent: number;
  now: number;
  resetAt?: number;
  nextRefreshAt?: number;
  error?: string;
  stale?: boolean;
  retryAt?: number;
}): ProviderUsageSnapshot {
  return {
    provider: params.provider,
    displayName: params.provider,
    profileId: params.profileId,
    windows: params.error
      ? []
      : [{ label: "5h", usedPercent: params.usedPercent, resetAt: params.resetAt ?? params.now + 4 * HOUR_MS }],
    observedAt: params.now,
    lastSuccessAt: params.error ? undefined : params.now,
    nextRefreshAt: params.nextRefreshAt ?? params.now + 10 * MINUTE_MS,
    stale: params.stale ?? Boolean(params.error),
    ...(params.error
      ? {
          error: params.error,
          refreshIssue: {
            message: params.error,
            observedAt: params.now,
            ...(params.retryAt !== undefined ? { retryAt: params.retryAt } : {}),
          },
        }
      : {}),
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  usageTesting.setDepsForTest(null);
  setCooldownEventSink(null);
  resetPausedAccountUsageRecheckForTests();
  __resetPeriodicTasksForTest();
});

describe("selectLongPausedAccounts", () => {
  it("selects direct OAuth, metered virtual, and cpa-key-billing account-wide long pauses", () => {
    const store = makeStore(
      {
        "anthropic:work": { type: "oauth", provider: "anthropic", expires: LONG_UNTIL },
        "openai-codex:default": { type: "oauth", provider: "openai-codex", expires: LONG_UNTIL },
        "xai:signin": { type: "token", provider: "xai", token: "xai-signin-fixture" }, // secret-scan-ok: inert fixture
        "anthropic:via:cliproxy:a1": makeVirtualAccount("anthropic", "a1"),
        "google-antigravity:via:cliproxy:a8": makeVirtualAccount("google-antigravity", "a8", {
          servedModels: ["gemini-4-neon-xhigh", "claude-opus-5-5"],
        }),
        "player-one-provider:plan-pro": {
          type: "api_key",
          provider: "player-one-provider",
          key: "p1-fixture", // secret-scan-ok: inert fixture
        },
        "player-one-trial:free-trial": {
          type: "api_key",
          provider: "player-one-trial",
          key: "p1-trial-fixture", // secret-scan-ok: inert fixture
        },
      },
      {
        "anthropic:work": { usageCooldownUntil: LONG_UNTIL, lastFailureAt: BASE_NOW - 20 * MINUTE_MS },
        "openai-codex:default": { usageCooldownUntil: LONG_UNTIL, lastFailureAt: BASE_NOW - 20 * MINUTE_MS },
        "xai:signin": { usageCooldownUntil: LONG_UNTIL, usageCooldownStartedAt: BASE_NOW - 30 * MINUTE_MS },
        "anthropic:via:cliproxy:a1": {
          modelCooldowns: { "claude-opus-5-5": { until: LONG_UNTIL, reason: "model_cooldown" } },
          lastFailureAt: BASE_NOW - 20 * MINUTE_MS,
        },
        "google-antigravity:via:cliproxy:a8": {
          modelCooldowns: { "gemini-4-neon-xhigh": { until: LONG_UNTIL, reason: "model_cooldown" } },
          lastFailureAt: BASE_NOW - 20 * MINUTE_MS,
        },
        "player-one-provider:plan-pro": {
          usageCooldownUntil: LONG_UNTIL,
          usageCooldownReason: "key_quota_exhausted",
          // Upstream model hold beside plan-limit pause: still selected for plan balance;
          // reconcile preserves modelCooldowns on cpa-key-billing.
          modelCooldowns: { "claude-sonnet-5-5": { until: LONG_UNTIL, reason: "model_cooldown" } },
          lastFailureAt: BASE_NOW - 20 * MINUTE_MS,
        },
        "player-one-trial:free-trial": {
          usageCooldownUntil: LONG_UNTIL,
          usageCooldownReason: "plan-limit",
          lastFailureAt: BASE_NOW - 20 * MINUTE_MS,
        },
      },
      {
        arcUse: {
          "google-antigravity:via:cliproxy:a8": {
            allowed: true,
            by: "operator",
            at: new Date(BASE_NOW - HOUR_MS).toISOString(),
          },
        },
      },
    );

    const selected = selectLongPausedAccounts({ store, now: BASE_NOW, config: {} });
    const byId = Object.fromEntries(selected.map((entry) => [entry.profileId, entry]));

    expect(Object.keys(byId).toSorted()).toEqual([
      "anthropic:via:cliproxy:a1",
      "anthropic:work",
      "google-antigravity:via:cliproxy:a8",
      "openai-codex:default",
      "player-one-provider:plan-pro",
      "player-one-trial:free-trial",
      "xai:signin",
    ]);
    expect(byId["anthropic:work"]?.initialDelayMs).toBe(10 * MINUTE_MS);
    expect(byId["anthropic:via:cliproxy:a1"]?.initialDelayMs).toBe(10 * MINUTE_MS);
    expect(byId["google-antigravity:via:cliproxy:a8"]).toMatchObject({
      usageProvider: "google-antigravity",
      isVirtual: true,
      initialDelayMs: 10 * MINUTE_MS,
    });
    expect(byId["openai-codex:default"]?.initialDelayMs).toBe(5 * MINUTE_MS);
    expect(byId["player-one-provider:plan-pro"]?.initialDelayMs).toBe(5 * MINUTE_MS);
    expect(byId["player-one-trial:free-trial"]?.initialDelayMs).toBe(5 * MINUTE_MS);
  });

  it("skips expired tokens, non-usage pauses, Copilot, cpa-key-billing model holds, and unmetered accounts", () => {
    const store = makeStore(
      {
        "player-one-trial:free-trial": {
          type: "api_key",
          provider: "player-one-trial",
          key: "p1-trial-fixture", // secret-scan-ok: inert fixture
        },
        "player-one-provider:default": {
          type: "api_key",
          provider: "player-one-provider",
          key: "p1-fixture", // secret-scan-ok: inert fixture
        },
        "anthropic:short": { type: "oauth", provider: "anthropic", expires: LONG_UNTIL },
        "anthropic:boundary": { type: "oauth", provider: "anthropic", expires: LONG_UNTIL },
        "anthropic:expired-oauth": { type: "oauth", provider: "anthropic", expires: BASE_NOW - MINUTE_MS },
        "anthropic:expired-token": {
          type: "token",
          provider: "anthropic",
          token: "ant-token-fixture", // secret-scan-ok: inert fixture
          expires: BASE_NOW - MINUTE_MS,
        },
        "anthropic:inflight-oauth": { type: "oauth", provider: "anthropic", expires: LONG_UNTIL },
        "anthropic:timeout-backoff": { type: "oauth", provider: "anthropic", expires: LONG_UNTIL },
        "anthropic:mixed-backoff": { type: "oauth", provider: "anthropic", expires: LONG_UNTIL },
        "anthropic:disabled": { type: "oauth", provider: "anthropic", expires: LONG_UNTIL },
        "anthropic:terminal-oauth": { type: "oauth", provider: "anthropic", expires: LONG_UNTIL },
        "anthropic:turned-off": { type: "oauth", provider: "anthropic", expires: LONG_UNTIL },
        "anthropic:arc-use-off": { type: "oauth", provider: "anthropic", expires: LONG_UNTIL },
        "anthropic:api-key": {
          type: "api_key",
          provider: "anthropic",
          key: "ant-key-fixture", // secret-scan-ok: inert fixture
        },
        "github-copilot:default": { type: "oauth", provider: "github-copilot", expires: LONG_UNTIL },
        "anthropic:via:cliproxy:auth-hold": makeVirtualAccount("anthropic", "a2"),
        "anthropic:via:cliproxy:not-found-hold": makeVirtualAccount("anthropic", "a3"),
        "anthropic:via:cliproxy:mixed-router-hold": makeVirtualAccount("anthropic", "a4"),
        "anthropic:via:cliproxy:paused-upstream": makeVirtualAccount("anthropic", "a9", {
          display: { status: "disabled_upstream" },
        }),
        "openai:via:cliproxy:api-virtual": makeVirtualAccount("openai", "a5", { accountKind: "api" }),
        "xai:api-key": {
          type: "api_key",
          provider: "xai",
          key: "xai-key-fixture", // secret-scan-ok: inert fixture
        },
        "moonshot:default": {
          type: "api_key",
          provider: "moonshot",
          key: "moon-fixture", // secret-scan-ok: inert fixture
        },
        "openai:default": {
          type: "api_key",
          provider: "openai",
          key: "oai-fixture", // secret-scan-ok: inert fixture
        },
        "google-gemini-cli:default": { type: "oauth", provider: "google-gemini-cli", expires: LONG_UNTIL },
        "xiaomi:default": {
          type: "api_key",
          provider: "xiaomi",
          key: "mi-fixture", // secret-scan-ok: inert fixture
        },
        "google-antigravity:host-1": {
          type: "machine",
          provider: "google-antigravity",
          nodeId: "host-1",
          status: "signed-in",
          statusAt: BASE_NOW,
        },
      },
      {
        // Upstream shared-router busy modelCooldown on cpa-key-billing must NOT be cleared by 0% billing reads.
        "player-one-trial:free-trial": {
          modelCooldowns: { "player-one-ai": { until: LONG_UNTIL, untilGiven: true, reason: "usage_limit_reached" } },
          lastFailureAt: BASE_NOW - 20 * MINUTE_MS,
        },
        "player-one-provider:default": {
          modelCooldowns: { "claude-sonnet-5-5": { until: LONG_UNTIL, reason: "model_cooldown" } },
          lastFailureAt: BASE_NOW - 20 * MINUTE_MS,
        },
        // Short pauses (<= 10 min remaining).
        "anthropic:short": { usageCooldownUntil: BASE_NOW + 5 * MINUTE_MS },
        "anthropic:boundary": { usageCooldownUntil: BASE_NOW + LONG_PAUSE_MIN_REMAINING_MS },
        // Expired or refreshing tokens must never be refreshed for this job.
        "anthropic:expired-oauth": { usageCooldownUntil: LONG_UNTIL },
        "anthropic:expired-token": { usageCooldownUntil: LONG_UNTIL },
        "anthropic:inflight-oauth": {
          usageCooldownUntil: LONG_UNTIL,
          oauthRefreshFailure: {
            credentialHash: "hash",
            kind: "in_flight",
            attemptCount: 1,
            failedAt: BASE_NOW - 10_000,
          },
        },
        // Ordinary failure backoffs (timeout, overload, auth) must not be wiped by a healthy quota read.
        "anthropic:timeout-backoff": {
          cooldownUntil: BASE_NOW + 25 * MINUTE_MS,
          failureCounts: { timeout: 3 },
        },
        "anthropic:mixed-backoff": {
          usageCooldownUntil: LONG_UNTIL,
          cooldownUntil: BASE_NOW + 25 * MINUTE_MS,
          failureCounts: { overloaded: 3 },
        },
        // Non-usage router holds (auth_unavailable, upstream_404_served_model, unknown reason) must stay put.
        "anthropic:via:cliproxy:auth-hold": {
          modelCooldowns: { "claude-opus-5-5": { until: LONG_UNTIL, reason: "auth_unavailable" } },
        },
        "anthropic:via:cliproxy:not-found-hold": {
          modelCooldowns: { "claude-opus-5-5": { until: LONG_UNTIL, reason: "upstream_404_served_model" } },
        },
        "anthropic:via:cliproxy:mixed-router-hold": {
          usageCooldownUntil: LONG_UNTIL,
          modelCooldowns: { "claude-opus-5-5": { until: LONG_UNTIL, reason: "auth_not_found" } },
        },
        // Auth/billing disable or terminal OAuth failure.
        "anthropic:disabled": {
          usageCooldownUntil: LONG_UNTIL,
          disabledUntil: LONG_UNTIL,
          disabledReason: "auth_permanent",
        },
        "anthropic:terminal-oauth": {
          usageCooldownUntil: LONG_UNTIL,
          oauthRefreshFailure: {
            credentialHash: "hash",
            kind: "terminal",
            attemptCount: 3,
            failedAt: BASE_NOW - MINUTE_MS,
          },
        },
        // Copilot has no reset time, so reconciliation can never lift its pause.
        "github-copilot:default": { usageCooldownUntil: LONG_UNTIL },
        // Usage-read skipped or unmetered accounts.
        "anthropic:turned-off": { usageCooldownUntil: LONG_UNTIL },
        "anthropic:arc-use-off": { usageCooldownUntil: LONG_UNTIL },
        "anthropic:api-key": { usageCooldownUntil: LONG_UNTIL },
        "anthropic:via:cliproxy:paused-upstream": { usageCooldownUntil: LONG_UNTIL },
        "openai:via:cliproxy:api-virtual": { usageCooldownUntil: LONG_UNTIL },
        "xai:api-key": { usageCooldownUntil: LONG_UNTIL },
        "moonshot:default": { usageCooldownUntil: LONG_UNTIL },
        "openai:default": { usageCooldownUntil: LONG_UNTIL },
        "google-gemini-cli:default": { usageCooldownUntil: LONG_UNTIL },
        "xiaomi:default": { usageCooldownUntil: LONG_UNTIL },
        "google-antigravity:host-1": { usageCooldownUntil: LONG_UNTIL },
      },
      {
        operatorDisabled: { "anthropic:turned-off": { setAt: BASE_NOW - HOUR_MS } },
        arcUse: {
          "anthropic:arc-use-off": { allowed: false, by: "operator", at: new Date(BASE_NOW - HOUR_MS).toISOString() },
        },
      },
    );

    expect(selectLongPausedAccounts({ store, now: BASE_NOW, config: {} })).toEqual([]);
  });
});

describe("runPausedAccountUsageRecheck", () => {
  it("does zero work and skips loadConfig when no account holds a long usage-limit pause", async () => {
    const loadConfigMock = vi.fn(() => ({}));
    const loadUsageMock = vi.fn(async (): Promise<UsageSummary> => ({ updatedAt: BASE_NOW, providers: [] }));
    const reconcileMock = vi.fn(async () => [] as string[]);

    const result = await runPausedAccountUsageRecheck({
      now: () => BASE_NOW,
      loadStore: () =>
        makeStore(
          {
            "anthropic:default": { type: "oauth", provider: "anthropic", expires: LONG_UNTIL },
            "anthropic:timeout": { type: "oauth", provider: "anthropic", expires: LONG_UNTIL },
            "anthropic:via:cliproxy:a2": makeVirtualAccount("anthropic", "a2"),
          },
          {
            "anthropic:default": { lastUsed: BASE_NOW - MINUTE_MS, usageCooldownUntil: BASE_NOW + 5 * MINUTE_MS },
            "anthropic:timeout": { cooldownUntil: BASE_NOW + 25 * MINUTE_MS, failureCounts: { timeout: 3 } },
            "anthropic:via:cliproxy:a2": {
              modelCooldowns: { "claude-opus-5-5": { until: LONG_UNTIL, reason: "auth_unavailable" } },
            },
          },
        ),
      loadConfig: loadConfigMock,
      loadUsage: loadUsageMock,
      reconcile: reconcileMock,
    });

    expect(result).toEqual({ paused: 0, checked: 0, lifted: 0, deferred: 0, failedIds: [] });
    expect(loadConfigMock).not.toHaveBeenCalled();
    expect(loadUsageMock).not.toHaveBeenCalled();
    expect(reconcileMock).not.toHaveBeenCalled();
  });

  it("respects initial wait, backs off 15m -> 30m -> 60m, honors Retry-After, and resets on a new pause", async () => {
    expect(computePauseRecheckBackoffMs(1)).toBe(PAUSE_RECHECK_BASE_BACKOFF_MS);
    expect(computePauseRecheckBackoffMs(2)).toBe(30 * MINUTE_MS);
    expect(computePauseRecheckBackoffMs(3)).toBe(PAUSE_RECHECK_MAX_BACKOFF_MS);
    expect(computePauseRecheckBackoffMs(8)).toBe(PAUSE_RECHECK_MAX_BACKOFF_MS);

    let now = BASE_NOW;
    const state = new Map<string, PauseRecheckState>();
    let lastFailureAt = BASE_NOW;
    const store = makeStore(
      { "anthropic:work": { type: "oauth", provider: "anthropic", expires: LONG_UNTIL + 48 * HOUR_MS } },
      { "anthropic:work": { usageCooldownUntil: BASE_NOW + 24 * HOUR_MS, lastFailureAt } },
    );

    let nextSnap = (): ProviderUsageSnapshot =>
      makeSnapshot({ provider: "anthropic", profileId: "anthropic:work", usedPercent: 100, now });
    const loadUsage = vi.fn(
      async (params: {
        providers: string[];
        profileId: string;
        awaitRefresh: true;
        noRefresh: true;
        skipLimitResets: true;
      }) => {
        // Never passes force: true (type-enforced and runtime-checked).
        expect(params).not.toHaveProperty("force");
        expect(params.awaitRefresh).toBe(true);
        expect(params.noRefresh).toBe(true);
        expect(params.skipLimitResets).toBe(true);
        expect(params.profileId).toBe("anthropic:work");
        return { updatedAt: now, providers: [nextSnap()] };
      },
    );
    const reconcile = vi.fn(async () => [] as string[]);

    const tick = () =>
      runPausedAccountUsageRecheck({
        now: () => now,
        loadStore: () => {
          const stats = store.usageStats?.["anthropic:work"];
          if (stats) {
            stats.lastFailureAt = lastFailureAt;
          }
          return store;
        },
        config: {},
        loadUsage,
        reconcile,
        state,
      });

    // Too soon after failure (Anthropic normalIntervalMs = 10m).
    now = BASE_NOW + 9 * MINUTE_MS;
    expect(await tick()).toMatchObject({ paused: 1, checked: 0 });
    expect(loadUsage).not.toHaveBeenCalled();

    // Check 1 at +10m: still full -> next check at +10m + 15m = +25m.
    now = BASE_NOW + 10 * MINUTE_MS;
    expect(await tick()).toMatchObject({ paused: 1, checked: 1, lifted: 0 });
    expect(loadUsage).toHaveBeenCalledTimes(1);

    now = BASE_NOW + 24 * MINUTE_MS;
    expect(await tick()).toMatchObject({ paused: 1, checked: 0 });
    expect(loadUsage).toHaveBeenCalledTimes(1);

    // Check 2 at +25m: still full -> next check at +25m + 30m = +55m.
    now = BASE_NOW + 25 * MINUTE_MS;
    expect(await tick()).toMatchObject({ paused: 1, checked: 1, lifted: 0 });
    expect(loadUsage).toHaveBeenCalledTimes(2);

    now = BASE_NOW + 54 * MINUTE_MS;
    expect(await tick()).toMatchObject({ paused: 1, checked: 0 });
    expect(loadUsage).toHaveBeenCalledTimes(2);

    // Check 3 at +55m: provider 429 with Retry-After 2h wins over the 60m ladder cap.
    now = BASE_NOW + 55 * MINUTE_MS;
    const retryAt = now + 2 * HOUR_MS;
    nextSnap = () =>
      makeSnapshot({
        provider: "anthropic",
        profileId: "anthropic:work",
        usedPercent: 100,
        now,
        error: "HTTP 429",
        retryAt,
        nextRefreshAt: retryAt,
      });
    expect(await tick()).toMatchObject({ paused: 1, checked: 1, lifted: 0 });
    expect(loadUsage).toHaveBeenCalledTimes(3);

    now = BASE_NOW + 55 * MINUTE_MS + 90 * MINUTE_MS;
    expect(await tick()).toMatchObject({ paused: 1, checked: 0 });
    expect(loadUsage).toHaveBeenCalledTimes(3);

    // Once Retry-After passes, check 4 runs; a subsequent new pause resets backoff.
    now = retryAt;
    nextSnap = () => makeSnapshot({ provider: "anthropic", profileId: "anthropic:work", usedPercent: 100, now });
    expect(await tick()).toMatchObject({ paused: 1, checked: 1, lifted: 0 });
    expect(loadUsage).toHaveBeenCalledTimes(4);

    // New failure advances pauseAnchorAt -> resets backoff and waits initialDelayMs (10m).
    lastFailureAt = now + 5 * MINUTE_MS;
    now = lastFailureAt + 9 * MINUTE_MS;
    expect(await tick()).toMatchObject({ paused: 1, checked: 0 });
    now = lastFailureAt + 10 * MINUTE_MS;
    expect(await tick()).toMatchObject({ paused: 1, checked: 1 });
    expect(loadUsage).toHaveBeenCalledTimes(5);
  });

  it("Run now checks immediately without doubling backoff when orchestrator still holds its floor", async () => {
    let now = BASE_NOW;
    const state = new Map<string, PauseRecheckState>();
    const store = makeStore(
      { "anthropic:work": { type: "oauth", provider: "anthropic", expires: LONG_UNTIL } },
      { "anthropic:work": { usageCooldownUntil: LONG_UNTIL, lastFailureAt: BASE_NOW - 20 * MINUTE_MS } },
    );

    const loadUsage = vi.fn(async () => ({
      updatedAt: BASE_NOW - 2 * MINUTE_MS,
      providers: [
        makeSnapshot({
          provider: "anthropic",
          profileId: "anthropic:work",
          usedPercent: 100,
          now: BASE_NOW - 2 * MINUTE_MS,
          nextRefreshAt: BASE_NOW + 8 * MINUTE_MS,
        }),
      ],
    }));
    const reconcile = vi.fn(async () => [] as string[]);

    // Run now hits orchestrator floor (observedAt < now && nextRefreshAt > now) -> does not double backoff.
    const first = await runPausedAccountUsageRecheck(
      { now: () => now, loadStore: () => store, config: {}, loadUsage, reconcile, state },
      { requested: true },
    );
    expect(first).toMatchObject({ paused: 1, checked: 1, lifted: 0 });
    expect(state.get("anthropic:work")?.checks).toBe(0);
    expect(state.get("anthropic:work")?.nextCheckAt).toBe(BASE_NOW + 8 * MINUTE_MS);

    // Once the orchestrator floor clears, a normal scheduled pass runs right away.
    now = BASE_NOW + 8 * MINUTE_MS;
    const second = await runPausedAccountUsageRecheck({
      now: () => now,
      loadStore: () => store,
      config: {},
      loadUsage,
      reconcile,
      state,
    });
    expect(second).toMatchObject({ paused: 1, checked: 1 });
    expect(loadUsage).toHaveBeenCalledTimes(2);
  });

  it("caps accounts checked per tick and rotates longest-unchecked first without starvation", async () => {
    let now = BASE_NOW;
    const state = new Map<string, PauseRecheckState>();
    const profiles: AuthProfileStore["profiles"] = {};
    const usageStats: Record<string, ProfileUsageStats> = {};
    for (const suffix of ["a", "b", "c"]) {
      const id = `anthropic:${suffix}`;
      profiles[id] = { type: "oauth", provider: "anthropic", expires: LONG_UNTIL };
      usageStats[id] = { usageCooldownUntil: LONG_UNTIL, lastFailureAt: BASE_NOW - HOUR_MS };
    }
    const store = makeStore(profiles, usageStats);
    const checkedOrder: string[] = [];
    const loadUsage = vi.fn(async (params: { profileId: string }) => {
      checkedOrder.push(params.profileId);
      return {
        updatedAt: now,
        providers: [makeSnapshot({ provider: "anthropic", profileId: params.profileId, usedPercent: 100, now })],
      };
    });
    const reconcile = vi.fn(async () => [] as string[]);

    const r1 = await runPausedAccountUsageRecheck({
      now: () => now,
      loadStore: () => store,
      config: {},
      loadUsage,
      reconcile,
      state,
      maxAccountsPerRun: 2,
    });
    expect(r1).toEqual({ paused: 3, checked: 2, lifted: 0, deferred: 1, failedIds: [] });
    expect(checkedOrder).toEqual(["anthropic:a", "anthropic:b"]);

    // Next tick immediately picks up the deferred account `c`.
    now += 5 * MINUTE_MS;
    const r2 = await runPausedAccountUsageRecheck({
      now: () => now,
      loadStore: () => store,
      config: {},
      loadUsage,
      reconcile,
      state,
      maxAccountsPerRun: 2,
    });
    expect(r2).toEqual({ paused: 3, checked: 1, lifted: 0, deferred: 0, failedIds: [] });
    expect(checkedOrder).toEqual(["anthropic:a", "anthropic:b", "anthropic:c"]);
  });

  it("keeps passes single-flight, continues past one account error, and fails the job run", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const store = makeStore(
      {
        "anthropic:a": { type: "oauth", provider: "anthropic", expires: LONG_UNTIL },
        "anthropic:b": { type: "oauth", provider: "anthropic", expires: LONG_UNTIL },
      },
      {
        "anthropic:a": { usageCooldownUntil: LONG_UNTIL, lastFailureAt: BASE_NOW - HOUR_MS },
        "anthropic:b": { usageCooldownUntil: LONG_UNTIL, lastFailureAt: BASE_NOW - HOUR_MS },
      },
    );
    const seen: string[] = [];
    const loadUsage = vi.fn(async (params: { profileId: string }) => {
      seen.push(params.profileId);
      if (params.profileId === "anthropic:a") {
        await gate;
        throw new Error("store unavailable");
      }
      return {
        updatedAt: BASE_NOW,
        providers: [
          makeSnapshot({ provider: "anthropic", profileId: params.profileId, usedPercent: 10, now: BASE_NOW }),
        ],
      };
    });
    const reconcile = vi.fn(async () => ["anthropic:b"]);

    const deps = {
      now: () => BASE_NOW,
      loadStore: () => store,
      config: {},
      loadUsage,
      reconcile,
    };
    const p1 = runPausedAccountUsageRecheck(deps);
    const p2 = runPausedAccountUsageRecheck(deps);
    release();
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1).toEqual({ paused: 2, checked: 1, lifted: 1, deferred: 0, failedIds: ["anthropic:a"] });
    expect(r2).toEqual(r1);
    expect(seen).toEqual(["anthropic:a", "anthropic:b"]);

    // Job wrapper surfaces failedIds as a thrown error for Background Tasks.
    resetPausedAccountUsageRecheckForTests();
    const job = pausedAccountUsageRecheckJob({
      now: () => BASE_NOW,
      loadStore: () => store,
      config: {},
      loadUsage: async (params) => {
        if (params.profileId === "anthropic:a") {
          throw new Error("store unavailable");
        }
        return { updatedAt: BASE_NOW, providers: [] };
      },
      reconcile: async () => [],
    });
    expect(job.name).toBe(PAUSED_ACCOUNT_USAGE_RECHECK_JOB);
    expect(job.intervalMs).toBe(PAUSED_ACCOUNT_USAGE_RECHECK_INTERVAL_MS);
    expect(job.ceilingMs).toBe(PAUSED_ACCOUNT_USAGE_RECHECK_CEILING_MS);
    await expect(job.run({ requested: false })).rejects.toThrow("anthropic:a");
  });

  it("lifts an early reset end-to-end with orchestrator, reconcile, and MaintenanceScheduler", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_NOW);

    const profileId = "anthropic:work";
    const store = makeStore(
      { [profileId]: { type: "oauth", provider: "anthropic", expires: LONG_UNTIL } },
      {
        [profileId]: {
          usageCooldownUntil: LONG_UNTIL,
          usageCooldownReason: "5h-limit",
          lastFailureAt: BASE_NOW,
          usageCooldownStartedAt: BASE_NOW,
        },
      },
    );
    vi.spyOn(storeModule, "loadAuthProfileStoreForRuntime").mockReturnValue(store);
    usageTesting.setDepsForTest({
      updateAuthProfileStoreWithLock: async ({ updater }) => (updater(store) ? store : null),
    });
    const events: CooldownEvent[] = [];
    setCooldownEventSink((event) => events.push(event));

    // Seed a prior 100% observation in the real orchestrator (hadObservation === true),
    // proving awaitRefresh waits for the due refresh instead of handing a stale snapshot to reconcile.
    const orchestrator = new ProviderUsageOrchestrator();
    let vendorPercent = 100;
    const vendorRead = vi.fn(
      async (): Promise<ProviderUsageSnapshot> => ({
        provider: "anthropic",
        displayName: "Claude",
        profileId,
        windows: [{ label: "5h", usedPercent: vendorPercent, resetAt: LONG_UNTIL }],
      }),
    );
    await orchestrator.load({
      auths: [{ provider: "anthropic", profileId, token: "tok-fixture" }], // secret-scan-ok: inert fixture
      now: BASE_NOW,
      read: vendorRead,
    });
    expect(vendorRead).toHaveBeenCalledTimes(1);

    const job = pausedAccountUsageRecheckJob({
      now: () => Date.now(),
      loadStore: () => store,
      config: {},
      loadUsage: async ({ now, awaitRefresh }) =>
        await orchestrator.load({
          auths: [{ provider: "anthropic", profileId, token: "tok-fixture" }], // secret-scan-ok: inert fixture
          now,
          awaitRefresh,
          read: vendorRead,
        }),
      reconcile: reconcileProviderUsageCooldowns,
    });
    const scheduler = startMaintenanceScheduler({ jobs: [job] });
    try {
      // Tick 1 at +5m: still inside Anthropic's 10m initial wait -> zero extra vendor reads.
      await vi.advanceTimersByTimeAsync(PAUSED_ACCOUNT_USAGE_RECHECK_INTERVAL_MS + 1_000);
      expect(vendorRead).toHaveBeenCalledTimes(1);
      expect(store.usageStats?.[profileId]?.usageCooldownUntil).toBe(LONG_UNTIL);

      // Tick 2 at +10m: initial wait and orchestrator floor cleared, fresh reading still 100% -> pause remains.
      await vi.advanceTimersByTimeAsync(PAUSED_ACCOUNT_USAGE_RECHECK_INTERVAL_MS + 1_000);
      expect(vendorRead).toHaveBeenCalledTimes(2);
      expect(store.usageStats?.[profileId]?.usageCooldownUntil).toBe(LONG_UNTIL);
      expect(events).toEqual([]);

      // Ticks at +15m and +20m stay inside the 15m per-account pause backoff -> no extra vendor reads.
      vendorPercent = 12;
      await vi.advanceTimersByTimeAsync(2 * PAUSED_ACCOUNT_USAGE_RECHECK_INTERVAL_MS);
      expect(vendorRead).toHaveBeenCalledTimes(2);
      expect(store.usageStats?.[profileId]?.usageCooldownUntil).toBe(LONG_UNTIL);

      // Once the 15m pause backoff clears (+25m / +30m), fresh reading sees 12% and lifts the pause early.
      await vi.advanceTimersByTimeAsync(2 * PAUSED_ACCOUNT_USAGE_RECHECK_INTERVAL_MS);
      expect(vendorRead).toHaveBeenCalledTimes(3);
      expect(store.usageStats?.[profileId]?.usageCooldownUntil).toBeUndefined();
      expect(events).toEqual([{ type: "cleared", profileId, provider: "anthropic" }]);

      // Subsequent ticks do zero reads now that the pause is gone.
      await vi.advanceTimersByTimeAsync(4 * PAUSED_ACCOUNT_USAGE_RECHECK_INTERVAL_MS);
      expect(vendorRead).toHaveBeenCalledTimes(3);
    } finally {
      await scheduler.stop();
    }
  });

  it("refuses to lift when a non-usage hold and newer shared read land during the pass", async () => {
    const profileId = "anthropic:via:cliproxy:a1";
    const selectedStore = makeStore(
      { [profileId]: makeVirtualAccount("anthropic", "a1") },
      {
        [profileId]: {
          modelCooldowns: { "claude-opus-5-5": { until: LONG_UNTIL, reason: "model_cooldown" } },
          lastFailureAt: BASE_NOW - 20 * MINUTE_MS,
        },
      },
    );
    const diskStore = structuredClone(selectedStore);
    vi.spyOn(storeModule, "loadAuthProfileStoreForRuntime").mockImplementation(() => diskStore);
    usageTesting.setDepsForTest({
      updateAuthProfileStoreWithLock: async ({ updater }) => (updater(diskStore) ? diskStore : null),
    });
    const events: CooldownEvent[] = [];
    setCooldownEventSink((event) => events.push(event));

    const result = await runPausedAccountUsageRecheck({
      now: () => BASE_NOW,
      loadStore: () => selectedStore,
      config: {},
      loadUsage: async () => {
        // Concurrent live turn writes a non-usage hold at T1 > T0, then a non-reconciling
        // caller refreshes the shared orchestrator at T2 > T1 (so observedAt > lastFailureAt).
        const t1 = BASE_NOW + 10_000;
        const t2 = BASE_NOW + 20_000;
        const prev = diskStore.usageStats?.[profileId];
        diskStore.usageStats = {
          ...diskStore.usageStats,
          [profileId]: {
            ...prev,
            lastFailureAt: t1,
            modelCooldowns: {
              ...prev?.modelCooldowns,
              "claude-sonnet-5-5": { until: LONG_UNTIL, reason: "upstream_404_served_model" },
            },
          },
        };
        return {
          updatedAt: t2,
          providers: [makeSnapshot({ provider: "anthropic", profileId, usedPercent: 10, now: t2 })],
        };
      },
      reconcile: reconcileProviderUsageCooldowns,
    });

    expect(result).toMatchObject({ paused: 1, checked: 1, lifted: 0 });
    expect(events).toEqual([]);
    expect(diskStore.usageStats?.[profileId]?.modelCooldowns).toEqual({
      "claude-opus-5-5": { until: LONG_UNTIL, reason: "model_cooldown" },
      "claude-sonnet-5-5": { until: LONG_UNTIL, reason: "upstream_404_served_model" },
    });
  });

  it("refuses to lift when a pre-lock hold (T_fail < T0) commits after loadStore", async () => {
    const profileId = "anthropic:via:cliproxy:a1";
    const selectedStore = makeStore(
      { [profileId]: makeVirtualAccount("anthropic", "a1") },
      {
        [profileId]: {
          usageCooldownUntil: LONG_UNTIL,
          usageCooldownReason: "5h-limit",
          lastFailureAt: BASE_NOW - 20 * MINUTE_MS,
        },
      },
    );
    const diskStore = structuredClone(selectedStore);
    vi.spyOn(storeModule, "loadAuthProfileStoreForRuntime").mockImplementation(() => diskStore);
    usageTesting.setDepsForTest({
      updateAuthProfileStoreWithLock: async ({ updater }) => (updater(diskStore) ? diskStore : null),
    });
    const events: CooldownEvent[] = [];
    setCooldownEventSink((event) => events.push(event));

    const result = await runPausedAccountUsageRecheck({
      now: () => BASE_NOW,
      loadStore: () => selectedStore,
      config: {},
      loadUsage: async () => {
        // recordProfileModelCooldown captured T_fail < T0 before acquiring the lock and
        // commits after loadStore() ran (so observedAt T0 > lastFailureAt T_fail).
        const tFail = BASE_NOW - 5_000;
        diskStore.usageStats = {
          ...diskStore.usageStats,
          [profileId]: {
            ...diskStore.usageStats?.[profileId],
            lastFailureAt: tFail,
            modelCooldowns: {
              "claude-sonnet-5-5": { until: LONG_UNTIL, reason: "auth_unavailable" },
            },
          },
        };
        return {
          updatedAt: BASE_NOW,
          providers: [makeSnapshot({ provider: "anthropic", profileId, usedPercent: 10, now: BASE_NOW })],
        };
      },
      reconcile: reconcileProviderUsageCooldowns,
    });

    expect(result).toMatchObject({ paused: 1, checked: 1, lifted: 0 });
    expect(events).toEqual([]);
    expect(diskStore.usageStats?.[profileId]?.usageCooldownUntil).toBe(LONG_UNTIL);
    expect(diskStore.usageStats?.[profileId]?.modelCooldowns).toEqual({
      "claude-sonnet-5-5": { until: LONG_UNTIL, reason: "auth_unavailable" },
    });
  });
});
