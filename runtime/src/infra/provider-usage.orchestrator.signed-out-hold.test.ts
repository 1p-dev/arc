import { describe, expect, it, vi } from "vitest";
import type { ProviderAuth } from "./provider-usage.auth.js";
import { ProviderUsageOrchestrator } from "./provider-usage.orchestrator.js";
import type { ProviderUsageSnapshot } from "./provider-usage.types.js";

const MINUTE = 60_000;
const START = Date.UTC(2026, 11, 30, 12, 0, 0);

function virtualClaude(profileId: string, prefix: string): ProviderAuth {
  return {
    provider: "anthropic",
    profileId,
    token: `router-client-key-${prefix}`, // secret-scan-ok: inert fixture
    viaLabel: "CLIProxyAPI",
    virtualAccount: {
      via: {
        adapter: "cliproxy",
        connectionProfileId: "cliproxy:default",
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

function okSnapshot(auth: ProviderAuth, usedPercent: number): ProviderUsageSnapshot {
  return {
    provider: auth.provider,
    displayName: "Claude",
    profileId: auth.profileId,
    ...(auth.viaLabel ? { viaLabel: auth.viaLabel } : {}),
    status: "active",
    windows: [{ label: "5h", usedPercent }],
  };
}

function signedOutSnapshot(auth: ProviderAuth, retryAt: number): ProviderUsageSnapshot {
  return {
    provider: auth.provider,
    displayName: "Claude",
    profileId: auth.profileId,
    ...(auth.viaLabel ? { viaLabel: auth.viaLabel } : {}),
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

function rateLimitSnapshot(auth: ProviderAuth, retryAt: number): ProviderUsageSnapshot {
  return {
    provider: auth.provider,
    displayName: "Claude",
    profileId: auth.profileId,
    ...(auth.viaLabel ? { viaLabel: auth.viaLabel } : {}),
    windows: [],
    error: "HTTP 429: rate limited",
    issue: {
      reason: "rate_limit",
      severity: "warning",
      title: "Rate limited",
      message: "Wait before retrying.",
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
        message: "Wait before retrying.",
        action: "wait",
        actionLabel: "Wait",
        attention: false,
      },
    },
  };
}

describe("ProviderUsageOrchestrator signed-out hold clearing", () => {
  it("clears a router account's 10m signed-out hold without dropping held windows and performs one reread", async () => {
    const orchestrator = new ProviderUsageOrchestrator();
    const a1 = virtualClaude("anthropic:via:cliproxy:a1", "a1");
    const a2 = virtualClaude("anthropic:via:cliproxy:a2", "a2");

    // Initial successful readings establish held windows for both router accounts.
    await orchestrator.load({
      auths: [a1, a2],
      now: START,
      read: async (auth) => okSnapshot(auth, auth.profileId === a1.profileId ? 25 : 40),
    });

    // At 10m, a1 hits a vendor 401 with a 10m retryAt hold; a2 stays healthy.
    const tFail = START + 10 * MINUTE;
    await orchestrator.load({
      auths: [a1, a2],
      now: tFail,
      awaitRefresh: true,
      read: async (auth) =>
        auth.profileId === a1.profileId ? signedOutSnapshot(auth, tFail + 10 * MINUTE) : okSnapshot(auth, 42),
    });

    const beforeClear = orchestrator.peekSnapshots(tFail + MINUTE).find((s) => s.profileId === a1.profileId);
    expect(beforeClear?.status).toBe("needs-sign-in");
    expect(beforeClear?.refreshIssue?.message).toBe("Signed out");
    expect(beforeClear?.windows).toEqual([{ label: "5h", usedPercent: 25 }]);

    // Clearing the signed-out hold drops the signed-out state immediately while keeping held windows.
    expect(orchestrator.clearSignedOutHold({ profileId: a1.profileId })).toBe(true);
    const afterClear = orchestrator.peekSnapshots(tFail + MINUTE).find((s) => s.profileId === a1.profileId);
    expect(afterClear?.status).toBe("active");
    expect(afterClear?.refreshIssue).toBeUndefined();
    expect(afterClear?.windows).toEqual([{ label: "5h", usedPercent: 25 }]);
    expect(afterClear?.stale).toBe(true);

    // Next ordinary load reads ONLY a1 once; sibling a2 stays inside its 10m floor.
    const read = vi.fn(async (auth: ProviderAuth) => okSnapshot(auth, 12));
    const summary = await orchestrator.load({
      auths: [a1, a2],
      now: tFail + 2 * MINUTE,
      read,
    });
    expect(read.mock.calls.map(([auth]) => auth.profileId)).toEqual([a1.profileId]);
    expect(summary.providers.find((s) => s.profileId === a1.profileId)).toMatchObject({
      status: "active",
      windows: [{ label: "5h", usedPercent: 12 }],
      refreshIssue: undefined,
      stale: false,
    });

    // Once only: the 10m floor is back in force immediately afterward.
    await orchestrator.load({
      auths: [a1, a2],
      now: tFail + 3 * MINUTE,
      read,
    });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("never clears a 429 Retry-After hold and only rereads healthy accounts when rereadIfHealthy is true", async () => {
    const orchestrator = new ProviderUsageOrchestrator();
    const limited = virtualClaude("anthropic:via:cliproxy:a1", "a1");
    const healthy = virtualClaude("anthropic:via:cliproxy:a2", "a2");

    await orchestrator.load({
      auths: [limited, healthy],
      now: START,
      read: async (auth) =>
        auth.profileId === limited.profileId ? rateLimitSnapshot(auth, START + 30 * MINUTE) : okSnapshot(auth, 15),
    });

    expect(orchestrator.clearSignedOutHold({ profileId: limited.profileId }, true)).toBe(false);
    expect(orchestrator.clearSignedOutHold({ profileId: healthy.profileId }, false)).toBe(false);

    const read = vi.fn(async (auth: ProviderAuth) => okSnapshot(auth, 18));
    await orchestrator.load({ auths: [limited, healthy], now: START + MINUTE, read });
    expect(read).not.toHaveBeenCalled();

    // When the router flag itself cleared on an account whose usage had not hit 401 yet, rereadIfHealthy queues one read.
    expect(orchestrator.clearSignedOutHold({ profileId: healthy.profileId }, true)).toBe(true);
    await orchestrator.load({ auths: [limited, healthy], now: START + 2 * MINUTE, read });
    expect(read.mock.calls.map(([auth]) => auth.profileId)).toEqual([healthy.profileId]);
  });

  it("keeps the 10m 401 retryAt hold on manual force refresh so pressing Refresh does not keep asking the provider", async () => {
    const orchestrator = new ProviderUsageOrchestrator();
    const viaSignedOut = virtualClaude("anthropic:via:cliproxy:a1", "a1");

    await orchestrator.load({
      auths: [viaSignedOut],
      now: START,
      read: async (auth) => signedOutSnapshot(auth, START + 10 * MINUTE),
    });

    const read = vi.fn(async (auth: ProviderAuth) => okSnapshot(auth, 5));
    await orchestrator.load({
      auths: [viaSignedOut],
      now: START + MINUTE,
      force: true,
      read,
    });
    expect(read).not.toHaveBeenCalled();
  });
});
