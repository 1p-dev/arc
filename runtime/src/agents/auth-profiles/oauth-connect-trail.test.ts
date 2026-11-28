import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderWebOAuth, ProviderWebOAuthCallbackResult } from "../../plugins/types.js";
import type { OAuthConnectResult } from "./oauth-connect-common.js";

/**
 * Every interactive sign-in leaves a record of starting and of how it ended,
 * in the gateway log and in the durable trail.
 *
 * The incident this pins (2026-09-28): an operator signed an account back in,
 * the dashboard kept calling it signed out, and nothing on the tenant could say
 * whether the sign-in had ever reached it. A success wrote no durable event, an
 * expired session wrote nothing anywhere, and the gateway log had gone with the
 * pod that wrote it.
 */

const trail = vi.hoisted(() => ({ write: vi.fn() }));
const mocks = vi.hoisted(() => ({
  resolveWebOAuth: vi.fn<(params: { provider: string }) => Promise<ProviderWebOAuth | undefined>>(),
  callback: vi.fn<() => Promise<ProviderWebOAuthCallbackResult>>(),
  settle: vi.fn<() => Promise<OAuthConnectResult>>(),
  upsert: vi.fn(async () => ({ profileId: "anthropic:d3", created: false, store: { profiles: {} } })),
  patchConfig: vi.fn(async () => {}),
  flushCaches: vi.fn(),
  projectCli: vi.fn(async () => {}),
  collectAccount: vi.fn(async () => undefined),
  backfillConnect: vi.fn(async () => {}),
  scheduleBackfill: vi.fn(),
}));

const testAnthropicWebOAuth: ProviderWebOAuth = {
  start: async () => ({
    ok: true,
    authUrl: "https://claude.ai/oauth/authorize?code=true",
    flowType: "code",
    session: { verifier: "verifier-1", state: "verifier-1" },
  }),
  callback: mocks.callback,
};

vi.mock("./oauth-debug-log.js", () => ({ writeOAuthDiagnosticEvent: trail.write }));
vi.mock("../../plugins/provider-runtime.runtime.js", () => ({
  resolveProviderWebOAuthWithPlugin: mocks.resolveWebOAuth,
}));
vi.mock("./profiles.js", () => ({ upsertOAuthAccountProfileVaultBacked: mocks.upsert }));
vi.mock("./oauth-connect-common.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./oauth-connect-common.js")>()),
  settleOAuthConnect: mocks.settle,
}));
vi.mock("./auth-config-patch.js", () => ({
  patchGatewayConfig: mocks.patchConfig,
  flushAuthCaches: mocks.flushCaches,
}));
vi.mock("./cli-projection.js", () => ({ projectCliCredentials: mocks.projectCli })); // secret-scan-ok: mock binding
vi.mock("./account-identity.js", () => ({
  bindAccountToCredential: vi.fn(),
  collectAccountProfileWithMeta: mocks.collectAccount,
}));
vi.mock("./connect-identity-backfill.js", () => ({
  backfillIdentitiesForOAuthConnect: mocks.backfillConnect,
  scheduleConnectAccountBackfill: mocks.scheduleBackfill,
}));

const { handleOnboardOAuthStart, pendingOAuthSessions } = await import("./oauth-start.js");
const { handleOnboardOAuthCallback } = await import("./oauth-callback.js");

const PASTED_CODE = "pasted-authorization-code-secret"; // secret-scan-ok: synthetic fixture

function logger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

function lines(log: ReturnType<typeof logger>): string[] {
  return [...log.info.mock.calls, ...log.warn.mock.calls, ...log.error.mock.calls].map((call) => String(call[0]));
}

async function startAnthropic(log: ReturnType<typeof logger>, profileId?: string): Promise<string> {
  const started = await handleOnboardOAuthStart({ provider: "anthropic", ...(profileId ? { profileId } : {}), log });
  if (!started.ok) {
    throw new Error(started.error);
  }
  return started.sessionId;
}

describe("the sign-in trail", () => {
  beforeEach(() => {
    trail.write.mockReset();
    mocks.resolveWebOAuth.mockReset();
    mocks.resolveWebOAuth.mockImplementation(async ({ provider }: { provider: string }) =>
      provider === "anthropic" ? testAnthropicWebOAuth : undefined,
    );
    mocks.callback.mockReset();
    mocks.settle.mockReset();
    mocks.upsert.mockClear();
    pendingOAuthSessions.clear();
  });

  it("records a sign-in's start and the row it was started from", async () => {
    const log = logger();
    await startAnthropic(log, "anthropic:d3");

    expect(trail.write).toHaveBeenCalledExactlyOnceWith("oauth_connect_attempt", {
      source: "oauth_connect",
      provider: "anthropic",
      originProfileId: "anthropic:d3",
    });
    expect(lines(log)).toEqual(["[oauth-connect] sign-in started provider=anthropic origin=anthropic:d3"]);
  });

  it("records a completed reconnect with the row it landed on", async () => {
    const log = logger();
    const sessionId = await startAnthropic(log, "anthropic:d3");
    trail.write.mockClear();
    log.info.mockClear();
    const expiresAt = Date.UTC(2026, 8, 28, 20);
    mocks.callback.mockResolvedValue({
      ok: true,
      credential: { access: "a", refresh: "r", expires: expiresAt },
    });
    mocks.settle.mockResolvedValue({
      ok: true,
      profileId: "anthropic:d3",
      outcome: "reconnected",
      created: false,
      expiresAt,
    });

    const result = await handleOnboardOAuthCallback({ sessionId, callbackUrl: PASTED_CODE, stateDir: "/state", log });

    expect(result).toMatchObject({ ok: true, outcome: "reconnected" });
    expect(trail.write).toHaveBeenCalledExactlyOnceWith("oauth_connect_success", {
      source: "oauth_connect",
      provider: "anthropic",
      profileId: "anthropic:d3",
      originProfileId: "anthropic:d3",
      status: "reconnected",
      expiresAt,
    });
    expect(lines(log)).toEqual([
      "[oauth-connect] sign-in completed provider=anthropic outcome=reconnected profile=anthropic:d3 " +
        "row=existing origin=anthropic:d3 expires=2026-09-28T20:00:00.000Z",
    ]);
  });

  it("records an expired or unknown session, which used to leave no trace at all", async () => {
    const log = logger();

    const result = await handleOnboardOAuthCallback({
      sessionId: "started-before-the-gateway-restarted",
      callbackUrl: PASTED_CODE,
      stateDir: "/state",
      log,
    });

    expect(result).toMatchObject({ ok: false, code: "session_expired" });
    expect(trail.write).toHaveBeenCalledExactlyOnceWith("oauth_connect_FAILED", {
      source: "oauth_connect",
      provider: "unknown",
      code: "session_expired",
    });
    expect(lines(log)).toEqual(["[oauth-connect] sign-in failed provider=unknown code=session_expired"]);
    expect(mocks.callback).not.toHaveBeenCalled();
  });

  it("records a reconnect that signed in as another connected account against both rows", async () => {
    const log = logger();
    const sessionId = await startAnthropic(log, "anthropic:d3");
    trail.write.mockClear();
    mocks.callback.mockResolvedValue({
      ok: true,
      credential: { access: "a", refresh: "r", expires: Date.UTC(2026, 8, 28, 20) },
    });
    mocks.settle.mockResolvedValue({
      ok: false,
      code: "other_account",
      wroteProfileId: "anthropic:d1",
      error: "That sign-in was for Claude (D1), which is already connected",
    });

    await handleOnboardOAuthCallback({ sessionId, callbackUrl: PASTED_CODE, stateDir: "/state", log });

    expect(trail.write).toHaveBeenCalledExactlyOnceWith("oauth_connect_FAILED", {
      source: "oauth_connect",
      provider: "anthropic",
      profileId: "anthropic:d1",
      originProfileId: "anthropic:d3",
      code: "other_account",
    });
    expect(log.warn).toHaveBeenCalledExactlyOnceWith(
      "[oauth-connect] sign-in failed provider=anthropic code=other_account origin=anthropic:d3 wrote=anthropic:d1",
    );
  });

  it("records a callback that threw, and still throws", async () => {
    const log = logger();
    const sessionId = await startAnthropic(log);
    trail.write.mockClear();
    mocks.callback.mockRejectedValue(new Error("boom"));

    await expect(
      handleOnboardOAuthCallback({ sessionId, callbackUrl: PASTED_CODE, stateDir: "/state", log }),
    ).rejects.toThrow("boom");
    expect(trail.write).toHaveBeenCalledExactlyOnceWith("oauth_connect_FAILED", {
      source: "oauth_connect",
      provider: "anthropic",
      code: "internal_error",
    });
  });

  it("records a sign-in that could not start, with its reason code", async () => {
    // A start that failed used to leave nothing: the operator's attempt was
    // indistinguishable from no attempt at all.
    const log = logger();

    const started = await handleOnboardOAuthStart({ provider: "gopher", profileId: "gopher:d3", log });

    expect(started).toMatchObject({ ok: false, error: "Unsupported OAuth provider: gopher" });
    expect(trail.write).toHaveBeenCalledExactlyOnceWith("oauth_connect_FAILED", {
      source: "oauth_connect",
      provider: "gopher",
      originProfileId: "gopher:d3",
      code: "start_failed",
    });
    expect(lines(log)).toEqual(["[oauth-connect] sign-in failed provider=gopher code=start_failed origin=gopher:d3"]);
  });

  it("records start_failed on the trail when plugin loading throws during oauth.start", async () => {
    mocks.resolveWebOAuth.mockRejectedValueOnce(new Error("plugin boom"));
    const log = logger();

    const started = await handleOnboardOAuthStart({ provider: "anthropic", profileId: "anthropic:d3", log });

    expect(started).toMatchObject({ ok: false });
    expect(trail.write).toHaveBeenCalledExactlyOnceWith("oauth_connect_FAILED", {
      source: "oauth_connect",
      provider: "anthropic",
      originProfileId: "anthropic:d3",
      code: "start_failed",
    });
  });

  describe("a callback whose pending sign-in is gone says why", () => {
    /** The same id as if another process (before a restart or a roll) had issued it. */
    function fromAnotherBoot(sessionId: string): string {
      const [, issued, uuid] = sessionId.split(".");
      return ["0badb0070000", issued, uuid].join(".");
    }

    it("a restart between start and paste fails as session_restarted, on the row the UI names", async () => {
      // The 2026-09-28 shape: the operator started a reconnect, the gateway
      // restarted, and the pasted code came back to a process that had never
      // heard of it. It used to read "Session expired or not found", the same
      // as a sign-in abandoned for an hour, against no row at all.
      const log = logger();
      const sessionId = await startAnthropic(log, "anthropic:d3");
      trail.write.mockClear();
      log.info.mockClear();

      const result = await handleOnboardOAuthCallback({
        sessionId: fromAnotherBoot(sessionId),
        callbackUrl: PASTED_CODE,
        profileId: "anthropic:d3",
        stateDir: "/state",
        log,
      });

      expect(result).toEqual({
        ok: false,
        code: "session_restarted",
        error: "This sign-in expired because Arc restarted after it began. Start the sign-in again.",
      });
      expect(trail.write).toHaveBeenCalledExactlyOnceWith("oauth_connect_FAILED", {
        source: "oauth_connect",
        provider: "anthropic",
        originProfileId: "anthropic:d3",
        code: "session_restarted",
      });
      expect(lines(log)).toEqual([
        "[oauth-connect] sign-in failed provider=anthropic code=session_restarted origin=anthropic:d3",
      ]);
      expect(mocks.callback).not.toHaveBeenCalled();
    });

    it("a sign-in older than its window fails as session_expired, whatever else happened", async () => {
      vi.useFakeTimers();
      try {
        const log = logger();
        const sessionId = await startAnthropic(log, "anthropic:d3");
        vi.advanceTimersByTime(10 * 60 * 1000 + 1);

        const result = await handleOnboardOAuthCallback({
          sessionId: fromAnotherBoot(sessionId),
          callbackUrl: PASTED_CODE,
          stateDir: "/state",
          log,
        });

        expect(result).toEqual({
          ok: false,
          code: "session_expired",
          error: "This sign-in expired: more than 10 minutes passed since it started. Start the sign-in again.",
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it("a sign-in that already ended fails as session_used", async () => {
      const log = logger();
      const sessionId = await startAnthropic(log, "anthropic:d3");
      // What a redeemed code or a refused exchange does to its session.
      pendingOAuthSessions.delete(sessionId);
      trail.write.mockClear();

      const result = await handleOnboardOAuthCallback({ sessionId, callbackUrl: PASTED_CODE, stateDir: "/state", log });

      expect(result).toMatchObject({ ok: false, code: "session_used" });
      expect(!result.ok && result.error).toContain("already been used");
      expect(trail.write).toHaveBeenCalledExactlyOnceWith("oauth_connect_FAILED", {
        source: "oauth_connect",
        provider: "unknown",
        code: "session_used",
      });
    });

    it("ignores a row hint that is not a profile id", async () => {
      const log = logger();

      await handleOnboardOAuthCallback({
        sessionId: "not-a-session",
        callbackUrl: PASTED_CODE,
        profileId: "anthropic d3 <script>",
        stateDir: "/state",
        log,
      });

      expect(trail.write).toHaveBeenCalledExactlyOnceWith("oauth_connect_FAILED", {
        source: "oauth_connect",
        provider: "unknown",
        code: "session_expired",
      });
    });
  });

  it("never writes the pasted code or the provider's words", async () => {
    const log = logger();
    const sessionId = await startAnthropic(log, "anthropic:d3");
    mocks.callback.mockResolvedValue({
      ok: false,
      code: "exchange_rejected",
      error: `Token exchange failed: provider said ${PASTED_CODE}`,
    });

    await handleOnboardOAuthCallback({ sessionId, callbackUrl: PASTED_CODE, stateDir: "/state", log });

    expect(JSON.stringify(trail.write.mock.calls)).not.toContain(PASTED_CODE);
    expect(lines(log).join("\n")).not.toContain(PASTED_CODE);
  });
});
