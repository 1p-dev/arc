import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useVitestBundledPlugins } from "../helpers/vitest-bundled-plugins.js";
import type { AccountProfile, OnboardStatus } from "../../runtime/src/agents/auth-profiles/onboard-status.js";

useVitestBundledPlugins(["anthropic", "anthropic-subscription"]);

const coreAuth = vi.hoisted(() => ({
  reconcileAuthProfileStoreReferences: vi.fn(() => false),
  repairAuthProfileStoreReferences: vi.fn(),
  resolveOAuthProfileCredential: vi.fn(),
  upsertAuthProfileAccount: vi.fn(),
}));

// The runtime module imports these from the auth-profile modules DIRECTLY, not
// through `player-one/plugin-sdk/provider-auth`. Doubled against the seam this would
// be inert and the real store writers would run.
vi.mock("../../runtime/src/agents/auth-profiles/integrity.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  reconcileAuthProfileStoreReferences: coreAuth.reconcileAuthProfileStoreReferences,
}));
vi.mock("../../runtime/src/agents/auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  repairAuthProfileStoreReferences: coreAuth.repairAuthProfileStoreReferences,
}));
vi.mock("../../runtime/src/agents/auth-profiles/profiles.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveOAuthProfileCredential: coreAuth.resolveOAuthProfileCredential,
  upsertAuthProfileAccount: coreAuth.upsertAuthProfileAccount,
}));

const PROFILE_ID = "anthropic:default";
const CURRENT_EXPIRES = 2_000_000_000_000;

function account(overrides: Partial<AccountProfile> = {}): AccountProfile {
  return {
    provider: "anthropic",
    profileSource: "oauth",
    email: "max@example.test",
    plan: "max",
    planLabel: "Claude Max 5x",
    rateTier: "default_claude_max_5x",
    fetchedAt: Date.now(),
    credentialExpiresAt: CURRENT_EXPIRES,
    tokenFingerprint: createHash("sha256").update("current-access").digest("hex").slice(0, 16),
    details: { rateLimitTier: "default_claude_max_5x" },
    ...overrides,
  };
}

function status(storedAccount: AccountProfile): OnboardStatus {
  return {
    hasCredentials: true,
    sources: [`profile:${PROFILE_ID}`],
    providers: [
      {
        id: PROFILE_ID,
        provider: "anthropic",
        source: "profile",
        type: "oauth",
        account: storedAccount,
        // Every real builder sets it (onboard-auth.ts:556, 618, 682); the
        // fixture was a ProviderInfo the status reader never produces.
        providerSwitchedOff: false,
      },
    ],
  };
}

function profileResponse(rateTier = "default_claude_max_20x"): Response {
  return new Response(
    JSON.stringify({
      account: {
        email: "max@example.test",
        full_name: "Max User",
        has_claude_max: true,
        uuid: "anthropic-user",
      },
      organization: {
        name: "Example",
        rate_limit_tier: rateTier,
        organization_type: "claude_max",
      },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

describe("backfillAccountProfiles", () => {
  let root: string;
  let previousEnv: Record<string, string | undefined>;
  let backfillAccountProfiles: typeof import("../../runtime/src/agents/auth-profiles/account-identity.js").backfillAccountProfiles;

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    root = fs.mkdtempSync(path.join(os.tmpdir(), "onboard-account-backfill-"));
    previousEnv = {
      HOME: process.env.HOME,
      USERPROFILE: process.env.USERPROFILE,
      PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR,
      PLAYER_ONE_AUTH_SINGLE_STORE: process.env.PLAYER_ONE_AUTH_SINGLE_STORE,
    };
    process.env.HOME = root;
    process.env.USERPROFILE = root;
    process.env.PLAYER_ONE_STATE_DIR = root;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "1";
    delete (globalThis as Record<string, unknown>).__g1_accountBackfillAttempts;

    const authDir = path.join(root, ".1p", "agents", "default", "agent");
    fs.mkdirSync(authDir, { recursive: true });
    fs.writeFileSync(
      path.join(authDir, "auth-profiles.json"),
      JSON.stringify({
        version: 1,
        profiles: {
          [PROFILE_ID]: {
            type: "oauth",
            provider: "anthropic",
            expires: CURRENT_EXPIRES,
            oauthRef: { source: "vault", provider: "player-one", id: "oauth-item" },
          },
        },
      }),
      "utf8",
    );

    coreAuth.resolveOAuthProfileCredential.mockResolvedValue({
      type: "oauth",
      provider: "anthropic",
      access: "current-access",
      refresh: "current-refresh",
      expires: CURRENT_EXPIRES,
    });
    coreAuth.upsertAuthProfileAccount.mockImplementation(
      async (input: { profileId: string; account: AccountProfile }) => ({
        version: 1,
        profiles: {},
        accounts: { [input.profileId]: input.account },
      }),
    );
    ({ backfillAccountProfiles } = await import("../../runtime/src/agents/auth-profiles/account-identity.js"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    delete (globalThis as Record<string, unknown>).__g1_accountBackfillAttempts;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const log = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

  it("self-heals a complete vault-backed account after credential rotation", async () => {
    const oldFetchedAt = Date.now() - 60_000;
    const current = status(
      account({
        fetchedAt: oldFetchedAt,
        credentialExpiresAt: CURRENT_EXPIRES - 60_000,
        tokenFingerprint: "old-fingerprint",
      }),
    );
    const fetchMock = vi.fn().mockResolvedValue(profileResponse());
    vi.stubGlobal("fetch", fetchMock);

    await backfillAccountProfiles(root, current, log());

    expect(coreAuth.resolveOAuthProfileCredential).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(coreAuth.upsertAuthProfileAccount).toHaveBeenCalledWith({
      profileId: PROFILE_ID,
      replaceAccountMetadata: true,
      expectedOAuthCredential: {
        access: "current-access",
        expires: CURRENT_EXPIRES,
      },
      account: expect.objectContaining({
        planLabel: "Claude Max 20x",
        rateTier: "default_claude_max_20x",
        credentialExpiresAt: CURRENT_EXPIRES,
        tokenFingerprint: createHash("sha256").update("current-access").digest("hex").slice(0, 16),
      }),
      agentDir: path.join(root, ".1p", "agents", "default", "agent"),
    });
    expect(current.providers[0]?.account).toMatchObject({
      planLabel: "Claude Max 20x",
      rateTier: "default_claude_max_20x",
      credentialExpiresAt: CURRENT_EXPIRES,
    });
    expect(current.providers[0]?.account?.fetchedAt).toBeGreaterThan(oldFetchedAt);
  });

  it("does not resolve a vault secret or call the provider for recent matching metadata", async () => {
    const current = status(account());
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await backfillAccountProfiles(root, current, log());

    expect(coreAuth.resolveOAuthProfileCredential).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(coreAuth.upsertAuthProfileAccount).not.toHaveBeenCalled();
  });

  it("periodically refreshes matching metadata after the freshness window", async () => {
    const current = status(account({ fetchedAt: Date.now() - 7 * 60 * 60_000 }));
    const fetchMock = vi.fn().mockResolvedValue(profileResponse());
    vi.stubGlobal("fetch", fetchMock);

    await backfillAccountProfiles(root, current, log());

    expect(coreAuth.resolveOAuthProfileCredential).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(coreAuth.upsertAuthProfileAccount).toHaveBeenCalledTimes(1);
  });

  it("preserves last-good metadata when the profile endpoint fails", async () => {
    const stored = account({
      fetchedAt: Date.now() - 60_000,
      credentialExpiresAt: CURRENT_EXPIRES - 60_000,
    });
    const current = status(stored);
    const fetchMock = vi.fn().mockResolvedValue(new Response("unavailable", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);

    await backfillAccountProfiles(root, current, log());
    await backfillAccountProfiles(root, current, log());

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(coreAuth.resolveOAuthProfileCredential).toHaveBeenCalledTimes(1);
    expect(coreAuth.upsertAuthProfileAccount).not.toHaveBeenCalled();
    expect(current.providers[0]?.account).toBe(stored);
    expect(current.providers[0]?.account).toMatchObject({
      planLabel: "Claude Max 5x",
      rateTier: "default_claude_max_5x",
    });
  });

  it("keeps the one-minute retry cadence for incomplete account capture", async () => {
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const current = status(account({ details: undefined }));
    const fetchMock = vi.fn().mockResolvedValue(new Response("unavailable", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);

    await backfillAccountProfiles(root, current, log());
    nowSpy.mockReturnValue(1_061_000);
    await backfillAccountProfiles(root, current, log());

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(coreAuth.resolveOAuthProfileCredential).toHaveBeenCalledTimes(2);
    expect(coreAuth.upsertAuthProfileAccount).not.toHaveBeenCalled();
  });
});
