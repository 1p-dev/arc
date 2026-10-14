import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";

const providerAuth = vi.hoisted(() => ({
  isAuthSingleStoreEnabled: vi.fn(),
  loadAuthProfileStore: vi.fn(),
}));
const providerRefresh = vi.hoisted(() => ({ refreshProviderOAuthProfile: vi.fn() }));

vi.mock("player-one/plugin-sdk/provider-auth", async () => {
  const actual = await vi.importActual<Record<string, unknown>>(
    "player-one/plugin-sdk/provider-auth",
  );
  const credentialState =
    await import("../../runtime/src/agents/auth-profiles/credential-state.js");
  return {
    ...actual,
    evaluateStoredCredentialEligibility: credentialState.evaluateStoredCredentialEligibility,
    isAuthSingleStoreEnabled: providerAuth.isAuthSingleStoreEnabled,
    loadAuthProfileStore: providerAuth.loadAuthProfileStore,
  };
});
vi.mock("player-one/plugin-sdk/provider-oauth-refresh", () => providerRefresh);
// auth-health moved into the runtime in chunk 11b and imports these directly
// rather than through the seams above. Doubled only on the seams these spies
// are never called and the real store read and refresh run.
vi.mock("../../runtime/src/agents/auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadAuthProfileStore: providerAuth.loadAuthProfileStore,
}));
vi.mock("../../runtime/src/agents/auth-profiles/provider-refresh.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  refreshProviderOAuthProfile: providerRefresh.refreshProviderOAuthProfile,
}));
// The seam exported this under the name `isAuthSingleStoreEnabled`; the module
// itself calls `isAuthSingleStore`. Same fact, same spy, the name the code uses.
vi.mock("../../runtime/src/agents/auth-profiles/symlinks.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isAuthSingleStore: providerAuth.isAuthSingleStoreEnabled,
}));

import { __testing } from "../../runtime/src/agents/auth-profiles/auth-health.js";

describe("auth health OAuth delegation", () => {
  let stateDir: string;
  // `ReturnType<typeof vi.spyOn>` drops the generics and resolves to the
  // constraint, which no concrete spy satisfies; name the spied function.
  let killSpy: MockInstance<typeof process.kill>;
  const previousEnv = {
    PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR,
    PLAYER_ONE_AUTH_SINGLE_STORE: process.env.PLAYER_ONE_AUTH_SINGLE_STORE,
    PLAYER_ONE_HOME: process.env.PLAYER_ONE_HOME,
    HOME: process.env.HOME,
    PLAYER_ONE_AGENT_DIR: process.env.PLAYER_ONE_AGENT_DIR,
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
  };

  /**
   * The canonical auth store hangs off the CONFIG HOME, and since 03652c89d
   * ("feat(canon): [BEHAVIOUR] fresh installs are born on the Player One names") the
   * config home is `.1p` only when that directory is really there --
   * otherwise `.easy`. `beforeEach` therefore seeds `.openclaw` under the
   * fixture home: this suite is about auth-health's delegation on an existing
   * install, not about the ladder, which canon owns.
   *
   * It used to be seeded by accident. Three cases `mkdirSync` this directory to
   * write a canonical file, and that side effect was the only reason they
   * resolved the name the helper spells; the cases that write nothing resolved
   * `.1p` and failed. The fresh end is pinned deliberately at the bottom.
   */
  function canonicalPath(): string {
    return path.join(stateDir, ".1p", "agents", "default", "agent", "auth-profiles.json");
  }

  function oauthCredential(provider = "anthropic") {
    return {
      type: "oauth" as const,
      provider,
      access: "access-private",
      refresh: "refresh-private",
      expires: Date.now() + 60_000,
    };
  }

  function logger() {
    return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    __testing.clearRefreshAttempts();
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "auth-health-refresh-"));
    fs.mkdirSync(path.join(stateDir, ".1p"), { recursive: true });
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    process.env.PLAYER_ONE_HOME = stateDir;
    process.env.HOME = stateDir;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "1";
    process.env.PLAYER_ONE_AGENT_DIR = path.join(stateDir, "agents", "main", "agent");
    process.env.PI_CODING_AGENT_DIR = process.env.PLAYER_ONE_AGENT_DIR;
    providerAuth.isAuthSingleStoreEnabled.mockReturnValue(true);
    providerAuth.loadAuthProfileStore.mockReturnValue({ version: 1, profiles: {} });
    providerRefresh.refreshProviderOAuthProfile.mockResolvedValue({
      status: "updated",
      store: { version: 1, profiles: {} },
      credential: {
        ...oauthCredential(),
        access: "fresh-access-private",
        refresh: "fresh-refresh-private",
        expires: Date.now() + 60 * 60_000,
      },
    });
    killSpy = vi.spyOn(process, "kill").mockReturnValue(true);
  });

  afterEach(() => {
    killSpy.mockRestore();
    vi.unstubAllGlobals();
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  it("recognises a vault OAuth reference as configured refresh material", () => {
    const credential = {
      type: "oauth" as const,
      provider: "anthropic",
      expires: Date.now() + 60_000,
      oauthRef: { source: "vault" as const, provider: "easy" as const, id: "oauth-item" },
    };

    expect(__testing.isOAuthCredential(credential)).toBe(true);
    expect(__testing.hasOAuthRefreshMaterial(credential)).toBe(true);
    expect(
      __testing.isOAuthCredential({
        type: "oauth",
        provider: "anthropic",
        expires: Date.now() + 60_000,
      }),
    ).toBe(false);
  });

  it("reads the gateway overlay but leaves a healthy CLI-only profile untouched", async () => {
    providerAuth.loadAuthProfileStore.mockReturnValue({
      version: 1,
      profiles: {
        "openai-codex:default": {
          ...oauthCredential("openai-codex"),
          expires: Date.now() + 3 * 60 * 60_000,
        },
      },
    });
    const log = logger();

    await __testing.runHealthCheck(log);

    expect(providerAuth.loadAuthProfileStore).toHaveBeenCalledOnce();
    expect(providerRefresh.refreshProviderOAuthProfile).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenLastCalledWith(
      expect.stringMatching(/check completed .* \(1 profiles\)$/),
    );
  });

  it("delegates a CLI-only proactive refresh as add-only gateway intent", async () => {
    const credential = oauthCredential("openai-codex"); // secret-scan-ok: synthetic fixture
    providerAuth.loadAuthProfileStore.mockReturnValue({
      version: 1,
      profiles: { "openai-codex:default": credential },
    });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await __testing.runHealthCheck(logger());

    expect(providerRefresh.refreshProviderOAuthProfile).toHaveBeenCalledWith({
      profileId: "openai-codex:default",
      provider: "openai-codex",
      source: "proactive_refresh",
      agentDir: path.dirname(canonicalPath()),
      bootstrapCredential: {
        profileId: "openai-codex:default",
        credential,
      },
    });
    expect(providerRefresh.refreshProviderOAuthProfile.mock.calls[0]?.[0]).not.toHaveProperty(
      "force",
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(killSpy).not.toHaveBeenCalled();
  });

  /**
   * The other end of that ladder, and the control that `canonicalPath` is not
   * simply a name this suite froze: with the historical tree taken away the
   * same delegation names the Player One canonical dir. A resolver that stopped
   * consulting the filesystem fails one of the pair whichever name it kept.
   */
  it("names the Player One canonical dir when the home carries no historical tree", async () => {
    fs.rmSync(path.join(stateDir, ".1p"), { recursive: true, force: true });

    await __testing.proactiveRefresh("anthropic:fresh", oauthCredential(), stateDir, logger());

    expect(providerRefresh.refreshProviderOAuthProfile).toHaveBeenCalledWith(
      expect.objectContaining({
        agentDir: path.join(stateDir, ".1p", "agents", "default", "agent"),
      }),
    );
  });

  it("uses the canonical profile instead of a conflicting external overlay", async () => {
    fs.mkdirSync(path.dirname(canonicalPath()), { recursive: true });
    fs.writeFileSync(
      canonicalPath(),
      `${JSON.stringify({
        version: 1,
        profiles: {
          "openai-codex:default": oauthCredential("anthropic"),
        },
      })}\n`,
      "utf8",
    );
    providerAuth.loadAuthProfileStore.mockReturnValue({
      version: 1,
      profiles: {
        "openai-codex:default": oauthCredential("openai-codex"),
      },
    });
    providerRefresh.refreshProviderOAuthProfile.mockResolvedValue({
      status: "terminal_suppressed",
      attemptCount: 1,
      failedAt: 1,
    });

    await __testing.runHealthCheck(logger());

    expect(providerRefresh.refreshProviderOAuthProfile).toHaveBeenCalledWith(
      expect.objectContaining({
        profileId: "openai-codex:default",
        provider: "anthropic",
        source: "proactive_refresh",
      }),
    );
    expect(providerRefresh.refreshProviderOAuthProfile.mock.calls[0]?.[0]).not.toHaveProperty(
      "bootstrapCredential",
    );
  });

  it("never bootstraps a CLI overlay hidden by a canonical removal tombstone", async () => {
    fs.mkdirSync(path.dirname(canonicalPath()), { recursive: true });
    fs.writeFileSync(
      canonicalPath(),
      `${JSON.stringify({
        version: 1,
        profiles: {},
        externalCliRemoved: {
          "openai-codex:default": { accountId: "removed", removedAt: Date.now() },
        },
      })}\n`,
      "utf8",
    );
    providerAuth.loadAuthProfileStore.mockReturnValue({
      version: 1,
      profiles: { "openai-codex:default": oauthCredential("openai-codex") },
    });

    await __testing.runHealthCheck(logger());

    expect(providerRefresh.refreshProviderOAuthProfile).not.toHaveBeenCalled();
  });

  it("defers the whole scan when the canonical store is unreadable", async () => {
    fs.mkdirSync(path.dirname(canonicalPath()), { recursive: true });
    fs.writeFileSync(canonicalPath(), "{not-json\n", "utf8");
    const log = logger();

    await __testing.runHealthCheck(log);

    expect(providerAuth.loadAuthProfileStore).not.toHaveBeenCalled();
    expect(providerRefresh.refreshProviderOAuthProfile).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(
      "[auth-health] canonical auth store unreadable; health check deferred",
    );
  });

  it.each([
    { status: "terminal_suppressed" as const, attemptCount: 1, failedAt: 1 },
    { status: "retry_deferred" as const, attemptCount: 1, retryAt: Date.now() + 60_000 },
  ])("keeps an automatic $status result quiet", async (result) => {
    providerRefresh.refreshProviderOAuthProfile.mockResolvedValue(result);
    const log = logger();

    await expect(
      __testing.proactiveRefresh("anthropic:blocked", oauthCredential(), stateDir, log),
    ).resolves.toBe(false);

    expect(providerRefresh.refreshProviderOAuthProfile).toHaveBeenCalledWith({
      profileId: "anthropic:blocked",
      provider: "anthropic",
      source: "proactive_refresh",
      agentDir: path.dirname(canonicalPath()),
    });
    expect(log.error).not.toHaveBeenCalled();
  });

  it("logs only the gateway's safe failure status and code", async () => {
    providerRefresh.refreshProviderOAuthProfile.mockResolvedValue({
      status: "exchange_failed",
      diagnostic: { code: "provider_unavailable", httpStatus: 503 },
      message: "OAuth refresh was rejected by the provider (HTTP 503, code provider_unavailable)",
    });
    const log = logger();

    await expect(
      __testing.proactiveRefresh("anthropic:failure", oauthCredential(), stateDir, log),
    ).resolves.toBe(false);

    // Since 0.3.220 the line also says how long the still-live credential
    // serves (operator ruling 2026-09-11); the provider's own message stays out.
    expect(log.error).toHaveBeenCalledWith(
      expect.stringMatching(
        /^\[auth-health\] OAuth refresh failed profile=anthropic:failure provider=anthropic status=exchange_failed code=provider_unavailable(; the credential still works until \S+, reconnect before then)?$/u,
      ),
    );
    expect(JSON.stringify(log.error.mock.calls)).not.toContain("OAuth refresh was rejected");
  });

  it("lets the gateway own successful projection and cache signalling", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      __testing.proactiveRefresh("anthropic:healthy", oauthCredential(), stateDir, logger()),
    ).resolves.toBe(true);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(killSpy).not.toHaveBeenCalled();
  });

  it("keeps the plugin cooldown around gateway intent", async () => {
    const log = logger();
    const credential = oauthCredential(); // secret-scan-ok: synthetic fixture

    await __testing.proactiveRefresh("anthropic:cooldown", credential, stateDir, log);
    await __testing.proactiveRefresh("anthropic:cooldown", credential, stateDir, log);

    expect(providerRefresh.refreshProviderOAuthProfile).toHaveBeenCalledTimes(1);
  });
});
