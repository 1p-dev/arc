import { afterEach, describe, expect, it, vi } from "vitest";
import {
  __testing as terminalEventsTesting,
  announceOAuthTerminalTransition,
} from "../agents/auth-profiles/oauth-terminal-events.js";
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
    expect(
      describeTerminalAccount({
        provider: "some-new-provider",
        profileId: "some-new-provider:default",
        credentialHash: "h",
        attemptCount: 1,
        atMs: 0,
      }),
    ).toBe("Some New Provider");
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
    const entry = append.mock.calls[0]![0];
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
        profileId: "anthropic:acct-1",
      },
    });
    expect(String(entry.text)).toContain("Claude (FRANK) can no longer refresh");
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
    const rejected = formatProviderTerminalNotice({
      provider: "anthropic",
      profileId: "anthropic:default",
      credentialHash: "h",
      attemptCount: 4,
      atMs: 0,
    });
    expect(rejected).toContain("the provider rejected its stored sign-in");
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
