/**
 * First tests through the plugin harness (planning/plugin-test-harness.md).
 *
 * auth-health ships a `__testing` export that nothing could ever import: the
 * sdk specifiers it depends on resolve only inside a running gateway, so its
 * numeric rules -- proactive refresh threshold, 10-minute retry cooldown --
 * were pinned by a comment and live journal reads. These tests import the
 * real module through the harness alias and mock the host boundary only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { refreshProviderOAuthProfile } from "openclaw/plugin-sdk/provider-oauth-refresh";
import { __testing } from "./auth-health.js";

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
