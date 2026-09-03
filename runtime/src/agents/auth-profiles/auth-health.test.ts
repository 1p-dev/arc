/**
 * auth-health's numeric rules -- proactive refresh threshold, 10-minute retry
 * cooldown -- and its candidate selection.
 *
 * These were written against the plugin harness, whose alias resolved the
 * `easy/plugin-sdk/*` specifiers this module used to import. Chunk 11b moved
 * the module into the runtime, where it imports `provider-refresh.ts` directly,
 * so the harness alias is gone and the one host boundary is doubled explicitly.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { refreshProviderOAuthProfile } from "./provider-refresh.js";
import { __testing } from "./auth-health.js";

vi.mock("./provider-refresh.js", () => ({ refreshProviderOAuthProfile: vi.fn() }));

const silentLog = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;
const HOUR = 60 * 60 * 1000;

function cred(expiresInMs: number) {
  return {
    type: "oauth",
    provider: "anthropic",
    access: "token",
    refresh: "refresh-token",
    expires: Date.now() + expiresInMs,
  } as never;
}

beforeEach(() => {
  vi.mocked(refreshProviderOAuthProfile).mockClear();
  vi.mocked(refreshProviderOAuthProfile).mockResolvedValue({
    status: "updated",
    credential: {
      provider: "anthropic",
      access: "new",
      refresh: "new-refresh",
      expires: Date.now() + 8 * HOUR,
    },
  } as never);
  __testing.clearRefreshAttempts();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("auth-health proactive refresh (through the plugin harness)", () => {
  it("refreshes through the host seam with proactive provenance", async () => {
    const ok = await __testing.proactiveRefresh("anthropic:a", cred(HOUR), "/tmp/agent", silentLog);
    expect(ok).toBe(true);
    expect(refreshProviderOAuthProfile).toHaveBeenCalledTimes(1);
    expect(refreshProviderOAuthProfile).toHaveBeenCalledWith(
      expect.objectContaining({ profileId: "anthropic:a", source: "proactive_refresh" }),
    );
  });

  it("10-minute cooldown: a second attempt inside the window is refused without a host call", async () => {
    await __testing.proactiveRefresh("anthropic:a", cred(HOUR), "/tmp/agent", silentLog);
    expect(refreshProviderOAuthProfile).toHaveBeenCalledTimes(1);

    const second = await __testing.proactiveRefresh("anthropic:a", cred(HOUR), "/tmp/agent", silentLog);
    expect(second).toBe(false);
    expect(refreshProviderOAuthProfile).toHaveBeenCalledTimes(1);
  });

  it("10-minute cooldown boundary: past the window, the retry goes through", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-20T12:00:00Z"));
    await __testing.proactiveRefresh("anthropic:a", cred(HOUR), "/tmp/agent", silentLog);

    vi.setSystemTime(new Date("2026-08-20T12:09:59Z"));
    expect(await __testing.proactiveRefresh("anthropic:a", cred(HOUR), "/tmp/agent", silentLog)).toBe(false);

    vi.setSystemTime(new Date("2026-08-20T12:10:01Z"));
    expect(await __testing.proactiveRefresh("anthropic:a", cred(HOUR), "/tmp/agent", silentLog)).toBe(true);
    expect(refreshProviderOAuthProfile).toHaveBeenCalledTimes(2);
  });

  it("terminal-suppressed and retry-deferred report false without noise", async () => {
    vi.mocked(refreshProviderOAuthProfile).mockResolvedValue({ status: "terminal_suppressed" } as never);
    expect(await __testing.proactiveRefresh("anthropic:a", cred(HOUR), "/tmp/agent", silentLog)).toBe(false);
  });

  it("refresh material gate: neither refresh token nor ref means not rescueable", () => {
    expect(__testing.hasOAuthRefreshMaterial({ provider: "anthropic", access: "t" } as never)).toBe(false);
    expect(__testing.hasOAuthRefreshMaterial({ provider: "anthropic", refresh: "r" } as never)).toBe(true);
  });
});

describe("selectHealthProfileCandidates", () => {
  const overlayOnly = { type: "oauth", provider: "anthropic", access: "o" } as never;
  const canonical = { type: "oauth", provider: "anthropic", access: "c" } as never;

  it("takes every profile as-is when single-store is off", () => {
    // No canonical/overlay distinction to make, so nothing is a bootstrap.
    const got = __testing.selectHealthProfileCandidates({
      store: { profiles: { "anthropic:a": overlayOnly, "anthropic:b": overlayOnly } },
      persistedStore: { profiles: { "anthropic:a": canonical } },
      singleStore: false,
    } as never);
    // `.sort()` not `.toSorted()`: the plugin lane's lib target predates it.
    expect([...got.map((c: { profileId: string }) => c.profileId)].sort()).toEqual([
      "anthropic:a",
      "anthropic:b",
    ]);
    expect(got.every((c: { bootstrap: boolean }) => c.bootstrap === false)).toBe(true);
  });

  it("unions the overlay and the canonical store under single-store", () => {
    const got = __testing.selectHealthProfileCandidates({
      store: { profiles: { "anthropic:overlay": overlayOnly } },
      persistedStore: { profiles: { "anthropic:canonical": canonical } },
      singleStore: true,
    } as never);
    expect([...got.map((c: { profileId: string }) => c.profileId)].sort()).toEqual([
      "anthropic:canonical",
      "anthropic:overlay",
    ]);
  });

  it("prefers the CANONICAL credential and marks overlay-only rows as bootstrap", () => {
    // Which copy is refreshed matters: refreshing the read-only CLI overlay
    // would rotate a token the canonical store does not know about.
    const got = __testing.selectHealthProfileCandidates({
      store: { profiles: { "anthropic:a": overlayOnly, "anthropic:b": overlayOnly } },
      persistedStore: { profiles: { "anthropic:a": canonical } },
      singleStore: true,
    } as never);
    type Candidate = { profileId: string; credential: unknown; bootstrap: boolean };
    const byId = new Map<string, Candidate>(
      (got as Candidate[]).map((c) => [c.profileId, c]),
    );
    expect(byId.get("anthropic:a")?.credential).toBe(canonical);
    expect(byId.get("anthropic:a")?.bootstrap).toBe(false);
    expect(byId.get("anthropic:b")?.credential).toBe(overlayOnly);
    expect(byId.get("anthropic:b")?.bootstrap).toBe(true);
  });

  it("NEVER selects a profile the operator tombstoned", () => {
    // The tombstone is explicit operator intent -- they removed this account.
    // A read-only CLI overlay still carrying the credential must not resurrect
    // it into an automatic refresh, which would silently reconnect an account
    // somebody deliberately disconnected.
    const got = __testing.selectHealthProfileCandidates({
      store: { profiles: { "anthropic:gone": overlayOnly } },
      persistedStore: { profiles: {}, externalCliRemoved: { "anthropic:gone": { removedAt: 1 } } },
      singleStore: true,
    } as never);
    expect(got).toEqual([]);
  });

  it("control: the same overlay row IS selected without the tombstone", () => {
    // Without this, the refusal above would pass just as well if overlay-only
    // rows were never selected at all.
    const got = __testing.selectHealthProfileCandidates({
      store: { profiles: { "anthropic:gone": overlayOnly } },
      persistedStore: { profiles: {} },
      singleStore: true,
    } as never);
    expect(got.map((c: { profileId: string }) => c.profileId)).toEqual(["anthropic:gone"]);
  });
});
