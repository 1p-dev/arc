import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const providerAuth = vi.hoisted(() => ({
  refreshOAuthProfileWithLock: vi.fn(),
}));

vi.mock("openclaw/plugin-sdk/provider-auth", async () => {
  const actual = await vi.importActual<Record<string, unknown>>(
    "openclaw/plugin-sdk/provider-auth",
  );
  const credentialState = await import(
    "../../easyclaw/src/agents/auth-profiles/credential-state.js"
  );
  return {
    ...actual,
    evaluateStoredCredentialEligibility: credentialState.evaluateStoredCredentialEligibility,
    refreshOAuthProfileWithLock: providerAuth.refreshOAuthProfileWithLock,
  };
});

import { __testing } from "../../plugin/src/auth-health.js";

describe("auth health vault-backed OAuth profiles", () => {
  let previousStateDir: string | undefined;
  let stateDir: string;

  beforeEach(() => {
    vi.clearAllMocks();
    __testing.clearRefreshAttempts();
    previousStateDir = process.env.OPENCLAW_STATE_DIR;
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "auth-health-refresh-"));
    process.env.OPENCLAW_STATE_DIR = stateDir;
  });

  afterEach(() => {
    if (previousStateDir === undefined) {
      delete process.env.OPENCLAW_STATE_DIR;
    } else {
      process.env.OPENCLAW_STATE_DIR = previousStateDir;
    }
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  it("recognises oauthRef as both a configured credential and refresh material", () => {
    const credential = {
      type: "oauth" as const,
      provider: "anthropic",
      expires: Date.now() + 60_000,
      oauthRef: { source: "vault", provider: "easy", id: "oauth-item" },
    };

    expect(__testing.isOAuthCredential(credential)).toBe(true);
    expect(__testing.hasOAuthRefreshMaterial(credential)).toBe(true);
  });

  it("rejects an OAuth profile with neither plaintext nor a valid reference", () => {
    const credential = {
      type: "oauth" as const,
      provider: "anthropic",
      expires: Date.now() + 60_000,
    };

    expect(__testing.isOAuthCredential(credential)).toBe(false);
  });

  it.each([
    { status: "terminal_suppressed" as const, attemptCount: 1, failedAt: 1 },
    { status: "retry_deferred" as const, attemptCount: 1, retryAt: Date.now() + 60_000 },
  ])("keeps an automatic $status refresh quiet", async (result) => {
    providerAuth.refreshOAuthProfileWithLock.mockResolvedValue(result);
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    await expect(
      __testing.proactiveRefresh(
        `anthropic:${result.status}`,
        {
          type: "oauth",
          provider: "anthropic",
          access: "access-token",
          refresh: "refresh-token",
          expires: Date.now() + 60_000,
        },
        stateDir,
        log,
      ),
    ).resolves.toBe(false);

    expect(log.info).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(stateDir, "oauth-debug.log"))).toBe(false);
    expect(providerAuth.refreshOAuthProfileWithLock.mock.calls[0]?.[0]).not.toHaveProperty("force");
  });

  it("logs the first exchange failure", async () => {
    providerAuth.refreshOAuthProfileWithLock.mockResolvedValue({
      status: "exchange_failed",
      error: new Error("provider unavailable"),
    });
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    await expect(
      __testing.proactiveRefresh(
        "anthropic:first-failure",
        {
          type: "oauth",
          provider: "anthropic",
          access: "access-token",
          refresh: "refresh-token",
          expires: Date.now() + 60_000,
        },
        stateDir,
        log,
      ),
    ).resolves.toBe(false);

    expect(log.error).toHaveBeenCalledOnce();
    const events = fs
      .readFileSync(path.join(stateDir, "oauth-debug.log"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { event: string; error?: string });
    expect(events).toEqual([
      expect.objectContaining({
        event: "proactive_refresh_FAILED",
        error: "provider unavailable",
      }),
    ]);
  });
});
