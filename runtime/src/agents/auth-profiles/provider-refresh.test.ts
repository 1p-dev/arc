import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const profiles = vi.hoisted(() => ({ refreshOAuthProfileWithLock: vi.fn() }));
const exchange = vi.hoisted(() => ({ exchangeProviderOAuthCredential: vi.fn() }));
const diagnostics = vi.hoisted(() => ({ writeOAuthDiagnosticEvent: vi.fn() }));
const cli = vi.hoisted(() => ({ provisionCliFromCanonical: vi.fn() }));
const logger = vi.hoisted(() => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn() }));

vi.mock("./profiles.js", () => profiles);
vi.mock("../provider-oauth-refresh.js", () => exchange);
vi.mock("./oauth-debug-log.js", () => diagnostics);
vi.mock("../claude-cli-provision.js", () => cli);
// Only the logger is stood in: the real constants stay, since the projection's provider
// runtime loads the auth store and its sidecar, which read them while they import.
vi.mock("./constants.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./constants.js")>()),
  log: logger,
}));

import { refreshProviderOAuthProfile } from "./provider-refresh.js";

const oldCredential = {
  type: "oauth" as const,
  provider: "anthropic",
  access: "old-access-private",
  refresh: "old-refresh-private",
  expires: 1,
};

describe("refreshProviderOAuthProfile", () => {
  let killSpy: ReturnType<typeof vi.spyOn>;
  // The cache-flush self-signal is sent only where a SIGUSR2 handler is
  // installed (the runtime run loop); a process without one would be
  // terminated by the signal's default action. Stand in for the runtime.
  const onSigusr2 = () => undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    killSpy = vi.spyOn(process, "kill").mockReturnValue(true);
    process.on("SIGUSR2", onSigusr2);
    cli.provisionCliFromCanonical.mockResolvedValue({ provisioned: true });
  });

  afterEach(() => {
    process.off("SIGUSR2", onSigusr2);
    killSpy.mockRestore();
  });

  it.each(["manual_refresh", "proactive_refresh"] as const)(
    "owns %s exchange intent, diagnostics, CLI projection, and cache signalling",
    async (source) => {
      const signal = new AbortController().signal;
      const freshExpiry = Date.now() + 60_000;
      const store = { version: 1, profiles: {} };
      exchange.exchangeProviderOAuthCredential.mockResolvedValue({
        access: "fresh-access-private",
        refresh: "fresh-refresh-private",
        expires: freshExpiry,
        idToken: "example-fresh-id-token",
      });
      profiles.refreshOAuthProfileWithLock.mockImplementation(async (input) => {
        const update = await input.exchange(oldCredential, signal);
        const credential = { ...oldCredential, ...update };
        store.profiles = { "anthropic:default": credential };
        await input.onPersisted?.({ store, credential });
        return { status: "updated", store, credential };
      });

      const result = await refreshProviderOAuthProfile({
        profileId: "anthropic:default",
        provider: "anthropic",
        source,
        agentDir: "/tmp/agent",
        bootstrapCredential: {
          profileId: "anthropic:default",
          credential: oldCredential, // secret-scan-ok: synthetic test credential
        },
        force: true,
      });

      expect(profiles.refreshOAuthProfileWithLock).toHaveBeenCalledWith({
        profileId: "anthropic:default",
        provider: "anthropic",
        agentDir: "/tmp/agent",
        bootstrapCredential: {
          profileId: "anthropic:default",
          credential: oldCredential, // secret-scan-ok: synthetic test credential
        },
        force: true,
        onPersisted: expect.any(Function),
        exchange: expect.any(Function),
      });
      expect(exchange.exchangeProviderOAuthCredential).toHaveBeenCalledWith({
        credential: oldCredential, // secret-scan-ok: synthetic test credential
        signal,
      });
      expect(cli.provisionCliFromCanonical).toHaveBeenCalledWith("claude", {
        store,
        onlyIfProfileId: "anthropic:default",
      });
      expect(cli.provisionCliFromCanonical.mock.invocationCallOrder[0]).toBeLessThan(
        killSpy.mock.invocationCallOrder[0],
      );
      expect(killSpy).toHaveBeenCalledWith(process.pid, "SIGUSR2");
      expect(result).toMatchObject({
        status: "updated",
        credential: { access: "fresh-access-private", refresh: "fresh-refresh-private" },
        freshIdToken: "example-fresh-id-token",
      });

      const serializedDiagnostics = JSON.stringify(diagnostics.writeOAuthDiagnosticEvent.mock.calls);
      expect(serializedDiagnostics).not.toContain("old-refresh-private");
      expect(serializedDiagnostics).not.toContain("fresh-refresh-private");
      expect(serializedDiagnostics).not.toContain("fresh-access-private");
      expect(serializedDiagnostics).not.toContain("example-fresh-id-token");
      expect(diagnostics.writeOAuthDiagnosticEvent).toHaveBeenCalledWith(
        source === "manual_refresh" ? "manual_refresh_success" : "proactive_refresh_success",
        expect.objectContaining({
          source,
          profileId: "anthropic:default",
          provider: "anthropic",
        }),
      );
    },
  );

  it.each(["manual_refresh", "proactive_refresh"] as const)(
    "runs %s post-persist work when an owner succeeds after its caller timed out",
    async (source) => {
      const freshExpiry = Date.now() + 60_000;
      const store = { version: 1, profiles: {} };
      const credential = {
        ...oldCredential,
        access: "late-access-private",
        refresh: "late-refresh-private",
        expires: freshExpiry,
      };
      let completeOwner!: () => Promise<void>;
      profiles.refreshOAuthProfileWithLock.mockImplementation(async (input) => {
        completeOwner = async () => await input.onPersisted?.({ store, credential });
        return { status: "exchange_failed", error: new Error("caller deadline") };
      });

      await expect(
        refreshProviderOAuthProfile({
          profileId: "anthropic:default",
          provider: "anthropic",
          source,
        }),
      ).resolves.toMatchObject({ status: "exchange_failed" });
      expect(cli.provisionCliFromCanonical).not.toHaveBeenCalled();
      expect(killSpy).not.toHaveBeenCalled();

      await completeOwner();

      expect(cli.provisionCliFromCanonical).toHaveBeenCalledTimes(1);
      expect(cli.provisionCliFromCanonical).toHaveBeenCalledWith("claude", {
        store,
        onlyIfProfileId: "anthropic:default",
      });
      expect(killSpy).toHaveBeenCalledTimes(1);
      expect(diagnostics.writeOAuthDiagnosticEvent).toHaveBeenCalledWith(
        source === "manual_refresh" ? "manual_refresh_success" : "proactive_refresh_success",
        expect.objectContaining({ source, profileId: "anthropic:default" }),
      );
    },
  );

  it("does not self-signal in a process with no SIGUSR2 handler (a CLI run, a test worker), but still projects the CLI", async () => {
    // Without the guard the signal's default action terminated the process:
    // auth-profiles.chutes.test.ts never ran a single case for that reason.
    process.off("SIGUSR2", onSigusr2);
    const freshExpiry = Date.now() + 60_000;
    const store = { version: 1, profiles: {} };
    exchange.exchangeProviderOAuthCredential.mockResolvedValue({
      access: "fresh-access-private",
      refresh: "fresh-refresh-private",
      expires: freshExpiry,
    });
    profiles.refreshOAuthProfileWithLock.mockImplementation(async (input) => {
      const update = await input.exchange(oldCredential, new AbortController().signal);
      const credential = { ...oldCredential, ...update };
      store.profiles = { "anthropic:default": credential };
      await input.onPersisted?.({ store, credential });
      return { status: "updated", store, credential };
    });

    await expect(
      refreshProviderOAuthProfile({
        profileId: "anthropic:default",
        provider: "anthropic",
        source: "manual_refresh",
      }),
    ).resolves.toMatchObject({ status: "updated" });
    expect(cli.provisionCliFromCanonical).toHaveBeenCalledTimes(1);
    expect(killSpy).not.toHaveBeenCalled();
  });

  it("returns a redacted gateway diagnostic and performs no post-persist work on exchange failure", async () => {
    const providerFailure = Object.assign(new Error("invalid_grant prose with secret-provider-body"), {
      oauthErrorCode: "temporarily_unavailable",
      status: 503,
    });
    exchange.exchangeProviderOAuthCredential.mockRejectedValue(providerFailure);
    profiles.refreshOAuthProfileWithLock.mockImplementation(async (input) => {
      try {
        await input.exchange(oldCredential, new AbortController().signal);
        throw new Error("expected exchange failure");
      } catch (error) {
        return { status: "exchange_failed", error };
      }
    });

    const result = await refreshProviderOAuthProfile({
      profileId: "anthropic:default",
      provider: "anthropic",
      source: "proactive_refresh",
    });

    expect(result).toMatchObject({
      status: "exchange_failed",
      diagnostic: { code: "temporarily_unavailable", httpStatus: 503 },
    });
    if (result.status !== "exchange_failed") {
      throw new Error("expected exchange failure");
    }
    expect(result.message).toBe("OAuth refresh request failed (HTTP 503, code temporarily_unavailable)");
    expect(result.message).not.toContain("secret-provider-body");
    expect(result.message).not.toContain("invalid_grant");
    expect(cli.provisionCliFromCanonical).not.toHaveBeenCalled();
    expect(killSpy).not.toHaveBeenCalled();
    expect(JSON.stringify(diagnostics.writeOAuthDiagnosticEvent.mock.calls)).not.toContain("secret-provider-body");
  });

  it.each([
    { status: "terminal_suppressed" as const, attemptCount: 2, failedAt: 123 },
    { status: "retry_deferred" as const, attemptCount: 2, retryAt: 456 },
  ])("does not exchange or signal for $status", async (blocked) => {
    profiles.refreshOAuthProfileWithLock.mockResolvedValue(blocked);

    await expect(
      refreshProviderOAuthProfile({
        profileId: "anthropic:default",
        provider: "anthropic",
        source: "proactive_refresh",
      }),
    ).resolves.toEqual(blocked);

    expect(exchange.exchangeProviderOAuthCredential).not.toHaveBeenCalled();
    expect(cli.provisionCliFromCanonical).not.toHaveBeenCalled();
    expect(killSpy).not.toHaveBeenCalled();
  });
});
