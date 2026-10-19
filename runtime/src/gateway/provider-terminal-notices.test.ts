import { afterEach, describe, expect, it, vi } from "vitest";
import {
  __testing as terminalEventsTesting,
  announceOAuthTerminalTransition,
} from "../agents/auth-profiles/oauth-terminal-events.js";
import {
  __testing as transientStreakTesting,
  announceOAuthTransientStreak,
} from "../agents/auth-profiles/oauth-transient-streak.js";
import type { AuthProfileStore, OAuthRefreshFailureState } from "../agents/auth-profiles/types.js";
import {
  describeTerminalAccount,
  formatProviderTerminalNotice,
  installProviderTerminalNotices,
} from "./provider-terminal-notices.js";

function store(displayName?: string): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "anthropic:acct-1": {
        type: "oauth",
        provider: "anthropic",
        expires: 1,
        ...(displayName ? { metadata: { displayName } } : {}),
      },
    },
  } as AuthProfileStore;
}

function terminal(hash: string): OAuthRefreshFailureState {
  return { credentialHash: hash, kind: "terminal", attemptCount: 4, failedAt: 1_700_000_000_000 };
}

describe("provider terminal notices (#453)", () => {
  afterEach(() => {
    terminalEventsTesting.reset();
    transientStreakTesting.reset();
  });

  it("labels the account like the provider list does", () => {
    expect(
      describeTerminalAccount({
        provider: "anthropic",
        profileId: "anthropic:acct-1",
        accountLabel: "FRANK",
        credentialHash: "h",
        attemptCount: 4,
        atMs: 0,
      }),
    ).toBe("Claude (FRANK)");
    // The 2026-09-15 report: an xAI account with no name of its own read as
    // "default" on the dashboard. The provider is named first, always, and the
    // profile id's tail is the account's last-resort label -- never the whole
    // subject. xAI has no usage reader, which is why it was the provider that
    // fell through every label table before the canon owned one.
    expect(
      describeTerminalAccount({
        provider: "xai",
        profileId: "xai:default",
        credentialHash: "h",
        attemptCount: 1,
        atMs: 0,
      }),
    ).toBe("xAI (default)");
    // An unknown id keeps the operator's own spelling rather than being
    // title-cased into a different-looking product.
    expect(
      describeTerminalAccount({
        provider: "some-new-provider",
        profileId: "some-new-provider:default",
        credentialHash: "h",
        attemptCount: 1,
        atMs: 0,
      }),
    ).toBe("some-new-provider (default)");
  });

  it("tells the operator once when a sign-in has failed transiently for a day (#14)", () => {
    const append = vi.fn(async (_entry: Record<string, unknown>) => ({ ok: true }) as const);
    const uninstall = installProviderTerminalNotices({
      append: append as never,
      resolveSessionKey: () => "agent:main:main",
    });
    const since = 1_700_000_000_000;
    const notified: OAuthRefreshFailureState = {
      credentialHash: "aabbccdd11223344aabbccdd11223344",
      kind: "transient",
      attemptCount: 26,
      failedAt: since + 25 * 3_600_000,
      retryAt: since + 26 * 3_600_000,
      firstFailedAt: since,
      transientNoticeAt: since + 25 * 3_600_000,
    };

    announceOAuthTransientStreak({
      store: store("FRANK"),
      profileId: "anthropic:acct-1",
      previous: undefined,
      next: notified,
    });
    // The next failure of the same run carries the notice: no second card.
    announceOAuthTransientStreak({
      store: store("FRANK"),
      profileId: "anthropic:acct-1",
      previous: notified,
      next: { ...notified, attemptCount: 27, failedAt: since + 26 * 3_600_000 },
    });

    expect(append).toHaveBeenCalledTimes(1);
    const entry = append.mock.calls[0][0];
    expect(entry).toMatchObject({
      sessionKey: "agent:main:main",
      type: "connection-status",
      severity: "warn",
      // The same rollup as the terminal card, which replaces it if the
      // provider later says the sign-in is dead.
      rollupKey: "provider-auth:anthropic:acct-1",
      idempotencyKey: `provider-transient:anthropic:acct-1:aabbccdd11223344:${since}`,
      data: {
        source: "provider-auth",
        status: "failed",
        provider: "Claude (FRANK)",
        providerId: "anthropic",
        profileId: "anthropic:acct-1",
        failingSinceMs: since,
      },
    });
    expect(String(entry.text)).toBe(
      "Claude (FRANK) has not been able to refresh its sign-in for 25 hours. The provider has not said the sign-in " +
        "is dead, so Player One keeps retrying every hour. If it does not recover, reconnect it under Settings -> Providers.",
    );
    expect(JSON.stringify(entry.data)).not.toContain("aabbccdd11223344");
    uninstall();
  });

  it("writes one durable card per dead credential on the main session", () => {
    const append = vi.fn(async (_entry: Record<string, unknown>) => ({ ok: true }) as const);
    const uninstall = installProviderTerminalNotices({
      append: append as never,
      resolveSessionKey: () => "agent:main:main",
    });

    announceOAuthTerminalTransition({
      store: store("FRANK"),
      profileId: "anthropic:acct-1",
      previous: undefined,
      next: terminal("aabbccdd11223344aabbccdd11223344"),
    });

    expect(append).toHaveBeenCalledTimes(1);
    const entry = append.mock.calls[0][0];
    expect(entry).toMatchObject({
      sessionKey: "agent:main:main",
      type: "connection-status",
      severity: "error",
      rollupKey: "provider-auth:anthropic:acct-1",
      idempotencyKey: "provider-terminal:anthropic:acct-1:aabbccdd11223344",
      data: {
        source: "provider-auth",
        status: "expired",
        provider: "Claude (FRANK)",
        // The ids an action targets stay separate from the headline subject,
        // so nothing has to parse "Claude (FRANK)" back into a provider.
        providerId: "anthropic",
        profileId: "anthropic:acct-1",
      },
    });
    expect(String(entry.text)).toContain("Claude (FRANK) can no longer sign in");
    expect(String(entry.text)).toContain("Settings -> Providers");
    // The full credential hash never reaches the transcript payload.
    expect(JSON.stringify(entry.data)).not.toContain("aabbccdd11223344");

    uninstall();
    announceOAuthTerminalTransition({
      store: store(),
      profileId: "anthropic:acct-1",
      previous: undefined,
      next: terminal("другой-hash-after-uninstall"),
    });
    expect(append).toHaveBeenCalledTimes(1);
  });

  it("explains a provider that cannot refresh differently from a rejection", () => {
    const withCode = formatProviderTerminalNotice({
      provider: "minimax",
      profileId: "minimax:default",
      credentialHash: "h",
      code: "refresh_not_supported",
      attemptCount: 1,
      atMs: 0,
    });
    expect(withCode).toContain("cannot refresh itself");
    expect(withCode).toContain("MiniMax (default)");
    // No code survived the exchange, but the state is terminal, so the notice
    // says what terminal means rather than shrugging.
    const rejected = formatProviderTerminalNotice({
      provider: "openai-codex",
      profileId: "openai-codex:work",
      accountLabel: "d4@example.com",
      credentialHash: "h",
      attemptCount: 4,
      atMs: 0,
    });
    expect(rejected).toContain(
      "ChatGPT subscription (d4@example.com) can no longer sign in: the provider refused its stored sign-in",
    );
  });

  it("never puts a raw code or a bare profile id in the operator's sentence", () => {
    const text = formatProviderTerminalNotice({
      provider: "xai",
      profileId: "xai:default",
      credentialHash: "h",
      code: "refresh_not_supported",
      attemptCount: 3,
      atMs: 0,
    });
    expect(text).toContain("xAI (default)");
    expect(text).not.toContain("refresh_not_supported");
    expect(text).not.toContain("xai:default");
  });

  it("stays quiet in the refresh path when the append fails", () => {
    // Deliberately a SYNCHRONOUS throw, not a rejection: the contract is async
    // now, and a dependency that throws before returning a promise is the case
    // most likely to escape a .then() chain and reach the caller.
    const append = vi.fn(() => {
      throw new Error("transcript unavailable");
    });
    installProviderTerminalNotices({
      append: append as never,
      resolveSessionKey: () => "agent:main:main",
    });

    expect(() =>
      announceOAuthTerminalTransition({
        store: store(),
        profileId: "anthropic:acct-1",
        previous: undefined,
        next: terminal("failing-append-hash"),
      }),
    ).not.toThrow();
    expect(append).toHaveBeenCalledTimes(1);
  });
});
