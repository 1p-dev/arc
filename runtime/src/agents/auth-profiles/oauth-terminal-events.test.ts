import { afterEach, describe, expect, it, vi } from "vitest";
import {
  __testing,
  announceOAuthTerminalTransition,
  onOAuthTerminalCredential,
  type OAuthTerminalCredentialEvent,
} from "./oauth-terminal-events.js";
import type { AuthProfileStore, OAuthRefreshFailureState } from "./types.js";

function store(overrides?: { displayName?: string; email?: string }): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "anthropic:acct-1": {
        type: "oauth",
        provider: "anthropic",
        expires: 1,
        ...(overrides?.displayName ? { metadata: { displayName: overrides.displayName } } : {}),
      },
    },
    ...(overrides?.email ? { accounts: { "anthropic:acct-1": { email: overrides.email } } } : {}),
  } as AuthProfileStore;
}

function failure(kind: OAuthRefreshFailureState["kind"], hash: string): OAuthRefreshFailureState {
  return { credentialHash: hash, kind, attemptCount: 4, failedAt: 1_700_000_000_000 };
}

function collect(): { events: OAuthTerminalCredentialEvent[]; unsub: () => void } {
  const events: OAuthTerminalCredentialEvent[] = [];
  const unsub = onOAuthTerminalCredential((event) => events.push(event));
  return { events, unsub };
}

describe("oauth terminal credential events (#453)", () => {
  afterEach(() => {
    __testing.reset();
  });

  it("announces the transient-to-terminal transition once", () => {
    const { events } = collect();
    const s = store({ displayName: "FRANK" });

    announceOAuthTerminalTransition({
      store: s,
      profileId: "anthropic:acct-1",
      previous: failure("transient", "hash-a"),
      next: failure("terminal", "hash-a"),
      now: 1_700_000_000_500,
    });
    // The same death is persisted again by another site or a forced retry.
    announceOAuthTerminalTransition({
      store: s,
      profileId: "anthropic:acct-1",
      previous: failure("terminal", "hash-a"),
      next: failure("terminal", "hash-a"),
    });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      provider: "anthropic",
      profileId: "anthropic:acct-1",
      accountLabel: "FRANK",
      credentialHash: "hash-a",
      attemptCount: 4,
      atMs: 1_700_000_000_500,
    });
  });

  it("says nothing for transient or in-flight states", () => {
    const { events } = collect();
    for (const kind of ["transient", "in_flight"] as const) {
      announceOAuthTerminalTransition({
        store: store(),
        profileId: "anthropic:acct-1",
        previous: undefined,
        next: failure(kind, "hash-b"),
      });
    }
    expect(events).toHaveLength(0);
  });

  it("announces a replacement credential dying as a new event", () => {
    const { events } = collect();
    const s = store();
    announceOAuthTerminalTransition({
      store: s,
      profileId: "anthropic:acct-1",
      previous: undefined,
      next: failure("terminal", "hash-first"),
    });
    // Operator reconnected; the new credential later dies too.
    announceOAuthTerminalTransition({
      store: s,
      profileId: "anthropic:acct-1",
      previous: failure("terminal", "hash-first"),
      next: failure("terminal", "hash-second"),
    });
    expect(events.map((event) => event.credentialHash)).toEqual(["hash-first", "hash-second"]);
  });

  it("falls back from the operator's name to the sign-in email", () => {
    const { events } = collect();
    announceOAuthTerminalTransition({
      store: store({ email: "frank@example.test" }),
      profileId: "anthropic:acct-1",
      previous: undefined,
      next: failure("terminal", "hash-c"),
    });
    expect(events[0]?.accountLabel).toBe("frank@example.test");
  });

  it("keeps a throwing subscriber away from the refresh path", () => {
    const bad = vi.fn(() => {
      throw new Error("delivery exploded");
    });
    onOAuthTerminalCredential(bad);
    const { events } = collect();

    expect(() =>
      announceOAuthTerminalTransition({
        store: store(),
        profileId: "anthropic:acct-1",
        previous: undefined,
        next: failure("terminal", "hash-d"),
      }),
    ).not.toThrow();
    expect(bad).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(1);
  });
});
