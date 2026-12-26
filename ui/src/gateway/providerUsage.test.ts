import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "./client";
import {
  getCachedProviderHealth,
  getCachedProviderUsage,
  getProviderUsageStore,
  formatProviderUsageFreshness,
  invalidateProviderUsage,
  loadProviderHealth,
  loadProviderUsage,
  providerHealthIndicatesSignedOut,
  providerUsageIndicatesSignedOut,
  type ProviderAccountIssue,
  type ProviderIssue,
  type ProviderHealthSummary,
  type ProviderUsageSnapshot,
  type ProviderUsageRefreshIssue,
  type ProviderUsageSummary,
} from "./providerUsage";
import { USAGE_POLL_INTERVAL_MS } from "./useVisiblePolling";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function gateway(summary: ProviderHealthSummary) {
  return {
    status: "connected",
    request: vi.fn(async () => ({ ok: true, payload: summary })),
  } as unknown as GatewayClient & { request: ReturnType<typeof vi.fn> };
}

beforeEach(() => invalidateProviderUsage());
afterEach(() => vi.useRealTimers());

describe("provider health cache", () => {
  it("deduplicates dashboard and Settings reads within the cache window", async () => {
    const summary: ProviderHealthSummary = {
      updatedAt: Date.now(),
      issues: [],
    };
    const gw = gateway(summary);

    await expect(loadProviderHealth(gw)).resolves.toBe(summary);
    await expect(loadProviderHealth(gw)).resolves.toBe(summary);

    expect(gw.request).toHaveBeenCalledTimes(1);
    expect(gw.request).toHaveBeenCalledWith("providers.health", {});
  });

  it("does not let an invalidated in-flight health read replace the fresh result", async () => {
    const stale = deferred<{ ok: true; payload: ProviderHealthSummary }>();
    const fresh = deferred<{ ok: true; payload: ProviderHealthSummary }>();
    const request = vi
      .fn()
      .mockReturnValueOnce(stale.promise)
      .mockReturnValueOnce(fresh.promise);
    const gw = { status: "connected", request } as unknown as GatewayClient;
    const staleSummary: ProviderHealthSummary = {
      updatedAt: 1,
      issues: [],
    };
    const freshSummary: ProviderHealthSummary = {
      updatedAt: 2,
      issues: [],
    };

    const staleLoad = loadProviderHealth(gw, { force: true });
    invalidateProviderUsage();
    const freshLoad = loadProviderHealth(gw, { force: true });

    expect(request).toHaveBeenCalledTimes(2);
    fresh.resolve({ ok: true, payload: freshSummary });
    await expect(freshLoad).resolves.toBe(freshSummary);
    stale.resolve({ ok: true, payload: staleSummary });
    await expect(staleLoad).resolves.toBeNull();
    expect(getCachedProviderHealth()).toBe(freshSummary);
  });
});

describe("provider usage cache", () => {
  it("supersedes an in-flight read when credentials change", async () => {
    const stale = deferred<{ ok: true; payload: ProviderUsageSummary }>();
    const fresh = deferred<{ ok: true; payload: ProviderUsageSummary }>();
    const request = vi
      .fn()
      .mockReturnValueOnce(stale.promise)
      .mockReturnValueOnce(fresh.promise);
    const gw = { status: "connected", request } as unknown as GatewayClient;
    const staleSummary: ProviderUsageSummary = {
      updatedAt: 1,
      providers: [
        {
          provider: "openai-codex",
          displayName: "ChatGPT",
          windows: [],
          error: "Signed out",
        },
      ],
    };
    const freshSummary: ProviderUsageSummary = {
      updatedAt: 2,
      providers: [
        { provider: "openai-codex", displayName: "ChatGPT", windows: [] },
      ],
    };

    const staleLoad = loadProviderUsage(gw, { force: true });
    invalidateProviderUsage();
    const freshLoad = loadProviderUsage(gw, { force: true });

    expect(request).toHaveBeenCalledTimes(2);
    fresh.resolve({ ok: true, payload: freshSummary });
    await expect(freshLoad).resolves.toBe(freshSummary);
    stale.resolve({ ok: true, payload: staleSummary });
    await expect(staleLoad).resolves.toBeNull();
    expect(getCachedProviderUsage()).toBe(freshSummary);
  });

  it("shares one initial request across mounted consumers", async () => {
    vi.useFakeTimers();
    const summary: ProviderUsageSummary = {
      updatedAt: 2,
      providers: [
        { provider: "anthropic", displayName: "Claude", windows: [] },
      ],
    };
    const request = vi.fn(async () => ({ ok: true, payload: summary }));
    const onStatus = vi.fn(() => () => {});
    const gw = {
      status: "connected",
      request,
      onStatus,
    } as unknown as GatewayClient;
    const store = getProviderUsageStore(gw);
    const firstConsumer = vi.fn();
    const secondConsumer = vi.fn();

    const unsubscribeFirst = store.subscribe(firstConsumer);
    const unsubscribeSecond = store.subscribe(secondConsumer);
    await store.refresh();

    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith("usage.status", {});
    expect(store.getSnapshot().data).toBe(summary);

    unsubscribeSecond();
    unsubscribeFirst();
  });

  it("coalesces concurrent manual refreshes", async () => {
    const initial: ProviderUsageSummary = { updatedAt: 1, providers: [] };
    const refreshed: ProviderUsageSummary = { updatedAt: 2, providers: [] };
    const pending = deferred<{ ok: true; payload: ProviderUsageSummary }>();
    const request = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, payload: initial })
      .mockReturnValueOnce(pending.promise);
    const gw = { status: "connected", request } as unknown as GatewayClient;
    const store = getProviderUsageStore(gw);
    await store.refresh(true);

    const first = store.refresh(true);
    const second = store.refresh(true);
    expect(first).toBe(second);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenLastCalledWith("usage.status", { force: true });

    pending.resolve({ ok: true, payload: refreshed });
    await expect(first).resolves.toBe(refreshed);
    await expect(second).resolves.toBe(refreshed);
  });

  it("keeps the last successful snapshot when refresh fails", async () => {
    const lastGood: ProviderUsageSummary = {
      updatedAt: 1,
      providers: [
        {
          provider: "anthropic",
          displayName: "Claude",
          windows: [{ label: "Session", usedPercent: 42 }],
        },
      ],
    };
    const request = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, payload: lastGood })
      .mockResolvedValueOnce({
        ok: false,
        error: { message: "Provider usage refresh timed out" },
      });
    const gw = { status: "connected", request } as unknown as GatewayClient;
    const store = getProviderUsageStore(gw);

    await store.refresh(true);
    await expect(store.refresh(true)).resolves.toBeNull();

    expect(store.getSnapshot()).toMatchObject({
      data: lastGood,
      loading: false,
      refreshing: false,
      error: "Provider usage refresh timed out",
    });
  });
});

describe("the read after a provider's own retry time", () => {
  const DAY = 24 * 60 * 60 * 1000;

  /** A mounted store whose one account says when it may be read again, and how often it has been asked for. */
  async function mounted(retryInMs: number) {
    vi.useFakeTimers();
    const summary: ProviderUsageSummary = {
      updatedAt: Date.now(),
      providers: [
        {
          provider: "sample-provider",
          displayName: "Sample Provider",
          windows: [],
          stale: true,
          nextRefreshAt: Date.now() + retryInMs,
        },
      ],
    };
    const request = vi.fn(async () => ({ ok: true, payload: summary }));
    const gw = { status: "connected", request, onStatus: vi.fn(() => () => {}) } as unknown as GatewayClient;
    const unsubscribe = getProviderUsageStore(gw).subscribe(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(request).toHaveBeenCalledTimes(1);
    return { request, unsubscribe };
  }

  it("waits quietly for a time 31 days off", async () => {
    const { request, unsubscribe } = await mounted(31 * DAY);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(request).toHaveBeenCalledTimes(1);
    // Any read in between, here the two-minute poll, sets the wait again: one read, and quiet after it.
    await vi.advanceTimersByTimeAsync(USAGE_POLL_INTERVAL_MS);
    expect(request).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it("asks once when a near time comes", async () => {
    const { request, unsubscribe } = await mounted(5_000);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(request).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(request).toHaveBeenCalledTimes(2);
    unsubscribe();
  });
});

describe("provider usage freshness", () => {
  const now = 1_000_000;
  const issue: ProviderIssue = {
    reason: "timeout",
    severity: "warning",
    title: "Usage update delayed",
    message: "The provider did not answer in time.",
    action: "retry",
    actionLabel: "Retry",
    attention: false,
  };
  const provider: ProviderUsageSnapshot = {
    provider: "anthropic",
    displayName: "Claude",
    windows: [],
  };
  const failedRefresh: ProviderUsageRefreshIssue = {
    message: issue.message,
    observedAt: now,
    retryAt: now + 125_000,
    issue,
  };

  // Two intents, one implementation. A countdown is something the operator
  // acts on, so it stays precise; "ago" is not, so it stays coarse. The rows
  // are paired deliberately: the same number must render differently by
  // PURPOSE, and a test of only one style would let the other drift.
  it("keeps a countdown precise and an elapsed time coarse", () => {
    const HOUR = 3_600_000;
    const DAY = 24 * HOUR;

    // Countdown: never a bare "1d" while hours remain.
    expect(
      formatProviderUsageFreshness(
        { ...provider, stale: true, lastSuccessAt: now - 5 * DAY, nextRefreshAt: now + DAY + 4 * HOUR },
        undefined,
        now,
      ),
    ).toBe("Updated 5d ago · retrying in 1d 4h");

    expect(
      formatProviderUsageFreshness(
        { ...provider, stale: true, lastSuccessAt: now - 5 * DAY, nextRefreshAt: now + 23 * HOUR },
        undefined,
        now,
      ),
    ).toBe("Updated 5d ago · retrying in 23h");

    expect(
      formatProviderUsageFreshness(
        { ...provider, stale: true, lastSuccessAt: now - 5 * DAY, nextRefreshAt: now + 90 * 60_000 },
        undefined,
        now,
      ),
    ).toBe("Updated 5d ago · retrying in 1h 30m");

    // ...and the elapsed half of the very same sentence stays coarse: 5d 3h
    // ago is not a thing anyone acts on.
    expect(
      formatProviderUsageFreshness(
        { ...provider, stale: true, lastSuccessAt: now - (5 * DAY + 3 * HOUR), nextRefreshAt: now + 23 * HOUR },
        undefined,
        now,
      ),
    ).toBe("Updated 5d ago · retrying in 23h");
  });

  it("formats updated, refreshing and retrying states", () => {
    expect(
      formatProviderUsageFreshness(
        { ...provider, lastSuccessAt: now - 65_000 },
        undefined,
        now,
      ),
    ).toBe("Updated 1m ago");
    expect(
      formatProviderUsageFreshness(
        { ...provider, lastSuccessAt: now - 65_000, refreshing: true },
        undefined,
        now,
      ),
    ).toBe("Updated 1m ago · refreshing");
    expect(
      formatProviderUsageFreshness(
        {
          ...provider,
          lastSuccessAt: now - 65_000,
          stale: true,
          nextRefreshAt: now + 185_000,
          refreshIssue: failedRefresh,
        },
        undefined,
        now,
      ),
    ).toBe("Updated 1m ago · retrying in 4m");
  });

  it("does not call a never-read account refreshing or retrying", () => {
    // A freshly connected provider has nothing to refresh and nothing to retry;
    // both words read as a fault on an account the operator just added.
    expect(
      formatProviderUsageFreshness(
        { ...provider, refreshing: true },
        undefined,
        now,
      ),
    ).toBe("Fetching usage");
    expect(
      formatProviderUsageFreshness(
        {
          ...provider,
          stale: true,
          nextRefreshAt: now + 185_000,
          refreshIssue: failedRefresh,
        },
        undefined,
        now,
      ),
    ).toBe("No usage yet · retrying in 4m");
  });

  it("still says nothing when a permanent auth failure owns the account", () => {
    expect(
      formatProviderUsageFreshness(
        {
          ...provider,
          stale: true,
          refreshIssue: {
            ...failedRefresh,
            issue: { ...issue, reason: "auth_permanent" },
          },
        },
        undefined,
        now,
      ),
    ).toBeNull();
  });

  it("keeps transient refresh failures separate from permanent account auth", () => {
    expect(
      providerUsageIndicatesSignedOut({
        ...provider,
        refreshIssue: failedRefresh,
      }),
    ).toBe(false);
    expect(
      providerUsageIndicatesSignedOut({
        ...provider,
        refreshIssue: {
          ...failedRefresh,
          issue: { ...issue, reason: "auth_permanent" },
        },
      }),
    ).toBe(true);
  });

  it("uses generic terminal OAuth health as signed-out state", () => {
    const terminal: ProviderAccountIssue = {
      reason: "auth_permanent",
      severity: "error",
      title: "Provider credentials rejected",
      message: "Reconnect this account.",
      action: "reconnect",
      actionLabel: "Reconnect provider",
      attention: true,
      profileId: "custom-oauth:account",
      provider: "custom-oauth",
      label: "account",
      credentialType: "oauth",
      source: "oauth_refresh",
    };

    expect(providerHealthIndicatesSignedOut(terminal)).toBe(true);
    expect(
      providerHealthIndicatesSignedOut({
        ...terminal,
        profileId: "minimax-portal:default",
        provider: "minimax-portal",
      }),
    ).toBe(true);
    expect(
      providerHealthIndicatesSignedOut({ ...terminal, source: "cooldown" }),
    ).toBe(false);
    expect(
      providerHealthIndicatesSignedOut({
        ...terminal,
        credentialType: "api_key",
      }),
    ).toBe(false);
    expect(
      providerHealthIndicatesSignedOut({ ...terminal, reason: "rate_limit" }),
    ).toBe(false);
    expect(providerHealthIndicatesSignedOut(undefined)).toBe(false);
  });
});
