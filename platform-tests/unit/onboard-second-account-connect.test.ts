import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";
import { useVitestBundledPlugins } from "../helpers/vitest-bundled-plugins.js";
import { chooseOAuthProfileId } from "../../runtime/src/agents/auth-profiles/accounts.js";

useVitestBundledPlugins(["anthropic", "anthropic-subscription", "openai-codex", "xai", "xai-subscription"]);

// Second-subscription overwrite regression: a second, DIFFERENT Anthropic
// subscription connected while an identity-less `anthropic:default` exists must
// become its own profile and leave the first credential untouched. The identity-less state is exactly what
// the live tenant had: a credential written before account capture existed (or
// whose capture failed), so the accounts map has no entry to compare against.
// The connect path must backfill the existing profile's identity, see that the
// incoming account differs, and pick a derived profile id.

const paths = vi.hoisted(() => ({ root: "", canonicalDir: "", stateDir: "" }));
const coreAuth = vi.hoisted(() => ({
  deleteAuthProfile: vi.fn(),
  loadAuthProfileStore: vi.fn(),
  refreshOAuthProfileWithLock: vi.fn(),
  resolveOAuthProfileCredential: vi.fn(),
  upsertAuthProfileAccount: vi.fn(),
  upsertOAuthAccountProfileVaultBacked: vi.fn(),
}));
const cliProjection = vi.hoisted(() => ({ provisionCliFromCanonical: vi.fn() }));

vi.mock("player-one/plugin-sdk/provider-auth", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ...coreAuth,
}));
// The account write moved into the runtime in chunk 11 unit 3, and the runtime
// module calls `upsertAuthProfileAccount` from `profiles.ts` directly rather
// than through the seam above. Doubled only on the seam, the real store writer
// would run against the fixture and the spy would never see the call.
vi.mock("../../runtime/src/agents/auth-profiles/profiles.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  deleteAuthProfile: coreAuth.deleteAuthProfile,
  upsertAuthProfileAccount: coreAuth.upsertAuthProfileAccount,
  upsertOAuthAccountProfileVaultBacked: coreAuth.upsertOAuthAccountProfileVaultBacked,
  resolveOAuthProfileCredential: coreAuth.resolveOAuthProfileCredential,
}));
vi.mock("player-one/plugin-sdk/claude-cli", () => cliProjection);
vi.mock("../../runtime/src/canon/paths.js", () => ({
  getCanonicalAuthDir: () => paths.canonicalDir,
  getConfigPath: () => `${paths.stateDir}/1p.json`,
  getStateDir: () => paths.stateDir,
  statePath: (...parts: string[]) => [paths.stateDir, ...parts].join("/"),
}));
// The consumer imports the seam now (chunk 11 moved the module to the
// runtime), so mocking the old plugin path would be INERT.
vi.mock("../../runtime/src/agents/auth-profiles/symlinks.js", () => ({
  ensureAuthProfileSymlinks: vi.fn(),
  isAuthSingleStore: () => true,
}));
vi.mock("../../runtime/src/config/mutate.js", () => ({
  composeAgentsIntoConfig: (config: unknown) => config,
  mutateConfigFile: vi.fn(async () => true),
  SKIP_WRITE: Symbol("skip-write"),
}));
vi.mock("../../runtime/src/config/legacy-config-copy.js", () => ({
  writeConfigAtomicSync: vi.fn(),
}));
// Chunk 11 unit 5 moved the OAuth callbacks into the runtime, and runtime code
// does not go through plugin-sdk seams: it imports canon, the auth-profile
// store and the config writers directly. Every double below is the same double
// as the seam ones above, re-aimed at the module the code now calls -- without
// them the seam doubles are inert and the real writers run against the fixture.
vi.mock("../../runtime/src/canon/paths.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolvePlayerOneStateDir: () => paths.stateDir,
  resolvePlayerOneConfigPath: () => `${paths.stateDir}/1p.json`,
  resolvePlayerOneCanonicalAuthDir: () => paths.canonicalDir,
}));
vi.mock("../../runtime/src/agents/claude-cli-provision.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  provisionCliFromCanonical: cliProjection.provisionCliFromCanonical,
}));
vi.mock("../../runtime/src/config/mutate.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  mutateConfigFile: vi.fn(async () => true),
}));
vi.mock("../../runtime/src/config/legacy-config-copy.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  writeLegacyConfigCopySync: vi.fn(),
}));
vi.mock("../../runtime/src/agents/auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadAuthProfileStore: coreAuth.loadAuthProfileStore,
}));
vi.mock("../../runtime/src/gateway/loopback/client.js", () => ({
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
  withLoopbackGateway: vi.fn(),
}));
vi.mock("../../runtime/src/gateway/loopback/subagent-backend.js", () => ({
  createPluginSubagentBackend: vi.fn(),
  shouldFallbackToLoopbackSubagent: vi.fn(() => false),
  createLoopbackGatewaySubagentBackend: vi.fn(),
}));

const ANTHROPIC_TOKEN_URL = "https://platform.claude.com/v1/oauth/token";
const ANTHROPIC_PROFILE_URL = "https://api.anthropic.com/api/oauth/profile";
const OPENAI_TOKEN_URL = "https://auth.openai.com/oauth/token";
const OPENAI_AUTH_CLAIM = "https://api.openai.com/auth";
const XAI_DISCOVERY_URL = "https://auth.x.ai/.well-known/openid-configuration";
const XAI_TOKEN_URL = "https://auth.x.ai/oauth2/token";
const XAI_USERINFO_URL = "https://auth.x.ai/oauth2/userinfo";

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig`;
}

function anthropicProfileResponse(email: string, uuid: string): Response {
  return new Response(
    JSON.stringify({
      account: { email, full_name: email, uuid, has_claude_max: true },
      organization: { name: "Org", rate_limit_tier: "default_claude_max_20x" },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function bearerOf(init: RequestInit | undefined): string {
  const headers = (init?.headers ?? {}) as Record<string, string>;
  return headers.Authorization ?? headers.authorization ?? "";
}

describe("OAuth multi-account connect", () => {
  // `ReturnType<typeof vi.spyOn>` drops the generics and resolves to the
  // constraint, which no concrete spy satisfies; name the spied function.
  let killSpy: MockInstance<typeof process.kill>;

  beforeEach(() => {
    vi.clearAllMocks();
    paths.root = fs.mkdtempSync(path.join(os.tmpdir(), "onboard-second-account-"));
    paths.stateDir = path.join(paths.root, "state");
    paths.canonicalDir = path.join(paths.root, "canonical");
    fs.mkdirSync(paths.stateDir, { recursive: true });
    fs.mkdirSync(paths.canonicalDir, { recursive: true });
    killSpy = vi.spyOn(process, "kill").mockReturnValue(true);
    cliProjection.provisionCliFromCanonical.mockReturnValue({
      provisioned: false,
      reason: "profile_not_selected",
    });
    coreAuth.upsertOAuthAccountProfileVaultBacked.mockImplementation(
      async (input: {
        preferredProfileId: string;
        credential: Record<string, unknown> & { provider: string; metadata?: Record<string, string> }; // secret-scan-ok: type only
        account?: Record<string, unknown>;
        newProfileMetadata?: Record<string, string>;
      }) => {
        const storePath = path.join(paths.canonicalDir, "auth-profiles.json");
        const store = JSON.parse(fs.readFileSync(storePath, "utf-8"));
        const profileId = chooseOAuthProfileId({
          provider: input.credential.provider,
          account: input.account,
          preferredProfileId: input.preferredProfileId,
          store,
        });
        const previous = store.profiles[profileId];
        const created = !previous;
        // The real writer's two metadata rules: operator metadata on an
        // existing row is carried forward, and `newProfileMetadata` applies
        // only to a row this write opens.
        store.profiles[profileId] = {
          ...input.credential,
          metadata: {
            ...(created ? input.newProfileMetadata : previous.metadata),
            ...input.credential.metadata,
          },
        };
        if (input.account) {
          store.accounts ??= {};
          store.accounts[profileId] = input.account;
        }
        if (store.usageStats?.[profileId]) {
          delete store.usageStats[profileId].oauthRefreshFailure;
        }
        fs.writeFileSync(storePath, JSON.stringify(store));
        return { profileId, credential: input.credential, store, created }; // secret-scan-ok: fixture passthrough
      },
    );
    // The #485 reconnect helpers read the store and retire through these two.
    coreAuth.loadAuthProfileStore.mockImplementation(() =>
      JSON.parse(fs.readFileSync(path.join(paths.canonicalDir, "auth-profiles.json"), "utf-8")),
    );
    coreAuth.deleteAuthProfile.mockImplementation(async ({ profileId }: { profileId: string }) => {
      const storePath = path.join(paths.canonicalDir, "auth-profiles.json");
      const store = JSON.parse(fs.readFileSync(storePath, "utf-8"));
      delete store.profiles[profileId];
      if (store.usageStats) delete store.usageStats[profileId];
      if (store.accounts) delete store.accounts[profileId];
      fs.writeFileSync(storePath, JSON.stringify(store));
      return { status: "removed" };
    });
    coreAuth.upsertAuthProfileAccount.mockImplementation(
      async (input: { profileId: string; account: Record<string, unknown> }) => {
        const storePath = path.join(paths.canonicalDir, "auth-profiles.json");
        const store = JSON.parse(fs.readFileSync(storePath, "utf-8"));
        if (!store.profiles[input.profileId]) return null;
        store.accounts ??= {};
        const previous = store.accounts[input.profileId] ?? {};
        store.accounts[input.profileId] = {
          ...previous,
          ...input.account,
          details: { ...(previous.details ?? {}), ...((input.account.details as object) ?? {}) },
        };
        fs.writeFileSync(storePath, JSON.stringify(store));
        return store;
      },
    );
  });

  afterEach(() => {
    killSpy.mockRestore();
    vi.unstubAllGlobals();
    fs.rmSync(paths.root, { recursive: true, force: true });
  });

  it("creates a second profile and leaves the identity-less first credential intact", async () => {
    // Seed the live store shape: one identity-less anthropic:default (no
    // `accounts` entry at all), exactly as on the affected tenant.
    const storePath = path.join(paths.canonicalDir, "auth-profiles.json");
    const seededCredential = {
      type: "oauth",
      provider: "anthropic",
      access: "old-access", // secret-scan-ok: synthetic fixture
      refresh: "old-refresh", // secret-scan-ok: synthetic fixture
      expires: Date.now() + 60_000,
    };
    fs.writeFileSync(
      storePath,
      JSON.stringify({ version: 1, profiles: { "anthropic:default": seededCredential } }),
    );

    // The connect-time backfill resolves the EXISTING profile's credential and
    // asks Anthropic who it belongs to; the token exchange mints the NEW
    // account's token. Route by bearer so the two identities differ.
    coreAuth.resolveOAuthProfileCredential.mockResolvedValue({ access: "old-access" });
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      if (target === ANTHROPIC_TOKEN_URL) {
        return new Response(
          JSON.stringify({
            access_token: "new-access", // secret-scan-ok: synthetic fixture
            refresh_token: "new-refresh", // secret-scan-ok: synthetic fixture
            expires_in: 3600,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (target === ANTHROPIC_PROFILE_URL) {
        return bearerOf(init) === "Bearer old-access"
          ? anthropicProfileResponse("one@x.com", "u-old") // pii-ok: synthetic fixture
          : anthropicProfileResponse("two@x.com", "u-new"); // pii-ok: synthetic fixture
      }
      throw new Error(`Unexpected fetch: ${target}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const { handleOnboardOAuthCallback } = await import(
      "../../runtime/src/agents/auth-profiles/oauth-callback.js"
    );
    const { handleOnboardOAuthStart } = await import("../../runtime/src/agents/auth-profiles/oauth-start.js");
    const started = await handleOnboardOAuthStart({ provider: "anthropic" });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const result = await handleOnboardOAuthCallback({
      sessionId: started.sessionId,
      callbackUrl: "test-auth-code",
      stateDir: paths.stateDir,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });

    // The different account got its own opaque profile id...
    expect(result).toMatchObject({ ok: true, profileId: expect.stringMatching(/^anthropic:acct-[0-9a-f]{8}$/) });
    expect(coreAuth.upsertOAuthAccountProfileVaultBacked).toHaveBeenCalledWith(
      expect.objectContaining({
        preferredProfileId: "anthropic:default",
        account: expect.objectContaining({ accountId: "u-new" }),
      }),
    );

    // ...the original credential survived byte-identical, and the backfill
    // recorded who owns it, so this store can never be mistaken again.
    const store = JSON.parse(fs.readFileSync(storePath, "utf-8"));
    expect(store.profiles["anthropic:default"]).toEqual(seededCredential);
    expect(store.accounts["anthropic:default"]).toMatchObject({
      email: "one@x.com", // pii-ok: synthetic fixture
      accountId: "u-old",
    });
  });

  it("re-auth of the SAME account still updates the existing profile in place", async () => {
    const storePath = path.join(paths.canonicalDir, "auth-profiles.json");
    fs.writeFileSync(
      storePath,
      JSON.stringify({
        version: 1,
        profiles: {
          "anthropic:default": {
            type: "oauth",
            provider: "anthropic",
            access: "old-access", // secret-scan-ok: synthetic fixture
            refresh: "old-refresh", // secret-scan-ok: synthetic fixture
            expires: Date.now() + 60_000,
          },
        },
      }),
    );

    coreAuth.resolveOAuthProfileCredential.mockResolvedValue({ access: "old-access" });
    const fetchMock = vi.fn(async (url: string | URL) => {
      const target = String(url);
      if (target === ANTHROPIC_TOKEN_URL) {
        return new Response(
          JSON.stringify({
            access_token: "new-access", // secret-scan-ok: synthetic fixture
            refresh_token: "new-refresh", // secret-scan-ok: synthetic fixture
            expires_in: 3600,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (target === ANTHROPIC_PROFILE_URL) {
        // Same identity for both tokens: a genuine re-auth.
        return anthropicProfileResponse("one@x.com", "u-old"); // pii-ok: synthetic fixture
      }
      throw new Error(`Unexpected fetch: ${target}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const { handleOnboardOAuthCallback } = await import(
      "../../runtime/src/agents/auth-profiles/oauth-callback.js"
    );
    const { handleOnboardOAuthStart } = await import("../../runtime/src/agents/auth-profiles/oauth-start.js");
    const started = await handleOnboardOAuthStart({ provider: "anthropic" });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const result = await handleOnboardOAuthCallback({
      sessionId: started.sessionId,
      callbackUrl: "test-auth-code",
      stateDir: paths.stateDir,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });

    expect(result).toMatchObject({ ok: true, profileId: "anthropic:default" });
    expect(coreAuth.upsertOAuthAccountProfileVaultBacked).toHaveBeenCalledWith(
      expect.objectContaining({
        preferredProfileId: "anthropic:default",
        account: expect.objectContaining({ accountId: "u-old" }),
      }),
    );
  });

  it("keeps two ChatGPT Team seats in the same workspace as separate profiles", async () => {
    const storePath = path.join(paths.canonicalDir, "auth-profiles.json");
    const firstCredential = {
      type: "oauth",
      provider: "openai-codex",
      access: "first-access", // secret-scan-ok: synthetic fixture
      refresh: "first-refresh", // secret-scan-ok: synthetic fixture
      expires: Date.now() + 60_000,
    };
    fs.writeFileSync(
      storePath,
      JSON.stringify({
        version: 1,
        profiles: { "openai-codex:default": firstCredential },
        accounts: {
          "openai-codex:default": {
            provider: "openai-codex",
            profileSource: "oauth",
            email: "seat-one@example.com", // pii-ok: synthetic fixture
            userId: "user-one",
            accountUserId: "membership-one",
            accountId: "shared-workspace",
            fetchedAt: Date.now(),
          },
        },
      }),
    );
    coreAuth.loadAuthProfileStore.mockImplementation(() =>
      JSON.parse(fs.readFileSync(storePath, "utf-8")),
    );

    const secondIdToken = makeJwt({
      email: "seat-two@example.com", // pii-ok: synthetic fixture
      [OPENAI_AUTH_CLAIM]: {
        chatgpt_plan_type: "team",
        chatgpt_account_id: "shared-workspace",
        chatgpt_user_id: "user-two",
        chatgpt_account_user_id: "membership-two",
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL) => {
        if (String(url) !== OPENAI_TOKEN_URL) throw new Error(`Unexpected fetch: ${url}`);
        return new Response(
          JSON.stringify({
            access_token: "second-access", // secret-scan-ok: synthetic fixture
            refresh_token: "second-refresh", // secret-scan-ok: synthetic fixture
            expires_in: 3600,
            id_token: secondIdToken, // secret-scan-ok: synthetic unsigned JWT fixture
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const { handleOnboardOAuthCallback } = await import(
      "../../runtime/src/agents/auth-profiles/oauth-callback.js"
    );
    const { handleOnboardOAuthStart } = await import("../../runtime/src/agents/auth-profiles/oauth-start.js");
    const started = await handleOnboardOAuthStart({ provider: "openai-codex" });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const result = await handleOnboardOAuthCallback({
      sessionId: started.sessionId,
      callbackUrl: "http://localhost:1455/auth/callback?code=test-code",
      stateDir: paths.stateDir,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });

    expect(result).toMatchObject({ ok: true, profileId: expect.stringMatching(/^openai-codex:acct-[0-9a-f]{8}$/) });
    const secondId = (result as { profileId: string }).profileId;
    const reloaded = JSON.parse(fs.readFileSync(storePath, "utf-8"));
    expect(reloaded.profiles["openai-codex:default"]).toEqual(firstCredential);
    expect(reloaded.profiles[secondId]).toMatchObject({
      type: "oauth",
      provider: "openai-codex",
      access: "second-access", // secret-scan-ok: synthetic fixture
    });
    expect(reloaded.accounts["openai-codex:default"].accountUserId).toBe("membership-one");
    expect(reloaded.accounts[secondId]).toMatchObject({
      email: "seat-two@example.com", // pii-ok: synthetic fixture
      userId: "user-two",
      accountUserId: "membership-two",
      accountId: "shared-workspace",
    });
  });

  it("keeps two xAI users in separate profiles", async () => {
    const storePath = path.join(paths.canonicalDir, "auth-profiles.json");
    const firstCredential = {
      type: "oauth",
      provider: "xai",
      access: "first-access", // secret-scan-ok: synthetic fixture
      refresh: "first-refresh", // secret-scan-ok: synthetic fixture
      expires: Date.now() + 60_000,
    };
    fs.writeFileSync(
      storePath,
      JSON.stringify({
        version: 1,
        profiles: { "xai:default": firstCredential },
        accounts: {
          "xai:default": {
            provider: "xai",
            profileSource: "oauth",
            userId: "user-a",
            email: "a@example.test", // pii-ok: synthetic fixture
            fetchedAt: Date.now(),
          },
        },
      }),
    );
    coreAuth.loadAuthProfileStore.mockImplementation(() =>
      JSON.parse(fs.readFileSync(storePath, "utf-8")),
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL) => {
        const target = String(url);
        if (target === XAI_DISCOVERY_URL) {
          return new Response(
            JSON.stringify({
              authorization_endpoint: "https://auth.x.ai/oauth2/authorize",
              token_endpoint: XAI_TOKEN_URL,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (target === XAI_TOKEN_URL) {
          return new Response(
            JSON.stringify({
              access_token: "second-access", // secret-scan-ok: synthetic fixture
              refresh_token: "second-refresh", // secret-scan-ok: synthetic fixture
              expires_in: 3600,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (target === XAI_USERINFO_URL) {
          return new Response(
            JSON.stringify({ sub: "user-b", email: "b@example.test", name: "User B" }), // pii-ok: synthetic fixture
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        throw new Error(`Unexpected fetch: ${target}`);
      }),
    );

    const { handleOnboardOAuthCallback } = await import(
      "../../runtime/src/agents/auth-profiles/oauth-callback.js"
    );
    const { handleOnboardOAuthStart } = await import("../../runtime/src/agents/auth-profiles/oauth-start.js");
    const started = await handleOnboardOAuthStart({ provider: "xai" });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const result = await handleOnboardOAuthCallback({
      sessionId: started.sessionId,
      callbackUrl: "test-auth-code",
      stateDir: paths.stateDir,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });

    expect(result).toMatchObject({ ok: true, profileId: expect.stringMatching(/^xai:acct-[0-9a-f]{8}$/) });
    const secondId = (result as { profileId: string }).profileId;
    const reloaded = JSON.parse(fs.readFileSync(storePath, "utf-8"));
    expect(reloaded.profiles["xai:default"]).toEqual(firstCredential);
    expect(reloaded.profiles[secondId]).toMatchObject({
      provider: "xai",
      access: "second-access", // secret-scan-ok: synthetic fixture
    });
    expect(reloaded.accounts[secondId]).toMatchObject({
      userId: "user-b",
      email: "b@example.test", // pii-ok: synthetic fixture
    });
  });

  describe("reconnect intent (#485)", () => {
    function seedStore(store: Record<string, unknown>): string {
      const storePath = path.join(paths.canonicalDir, "auth-profiles.json");
      fs.writeFileSync(storePath, JSON.stringify(store));
      return storePath;
    }
    const log = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

    function wire(identityByBearer: Record<string, [string, string]>): void {
      coreAuth.resolveOAuthProfileCredential.mockResolvedValue({ access: "old-access" });
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string | URL, init?: RequestInit) => {
          const target = String(url);
          if (target === ANTHROPIC_TOKEN_URL) {
            return new Response(
              JSON.stringify({
                access_token: "new-access", // secret-scan-ok: synthetic fixture
                refresh_token: "new-refresh", // secret-scan-ok: synthetic fixture
                expires_in: 3600,
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (target === ANTHROPIC_PROFILE_URL) {
            const found = identityByBearer[bearerOf(init)] ?? identityByBearer["*"];
            if (!found) throw new Error(`No identity for ${bearerOf(init)}`);
            return anthropicProfileResponse(found[0], found[1]);
          }
          throw new Error(`Unexpected fetch: ${target}`);
        }),
      );
    }

    it("retires a dead origin row and carries its name when the identities differ", async () => {
      const storePath = seedStore({
        version: 1,
        profiles: {
          "anthropic:d1-dead": {
            type: "oauth",
            provider: "anthropic",
            access: "old-access", // secret-scan-ok: synthetic fixture
            refresh: "dead-refresh", // secret-scan-ok: synthetic fixture
            expires: Date.now() - 60_000,
            metadata: { displayName: "D1" },
          },
        },
        usageStats: {
          "anthropic:d1-dead": {
            oauthRefreshFailure: {
              credentialHash: "h",
              kind: "terminal",
              attemptCount: 4,
              failedAt: Date.now() - 1_000,
            },
          },
        },
      });
      wire({ "Bearer old-access": ["one@x.com", "u-old"], "*": ["two@x.com", "u-new"] }); // pii-ok: synthetic

      const { handleOnboardOAuthCallback } = await import(
      "../../runtime/src/agents/auth-profiles/oauth-callback.js"
    );
      const { handleOnboardOAuthStart } = await import("../../runtime/src/agents/auth-profiles/oauth-start.js");
      const started = await handleOnboardOAuthStart({
        provider: "anthropic",
        profileId: "anthropic:d1-dead",
      });
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      const result = await handleOnboardOAuthCallback({
        sessionId: started.sessionId,
        callbackUrl: "test-auth-code",
        stateDir: paths.stateDir,
        log: log(),
      });
      expect(result).toMatchObject({ ok: true });

      const store = JSON.parse(fs.readFileSync(storePath, "utf-8"));
      // The dead origin is gone -- no silent parallel signed-out ghost...
      expect(store.profiles["anthropic:d1-dead"]).toBeUndefined();
      // ...the fresh account has its own row (the occupied dead row was NOT
      // rebound: unproven identity never overwrites)...
      const fresh = Object.keys(store.profiles).find((id) => id !== "anthropic:d1-dead");
      expect(fresh).toBeTruthy();
      // ...and the operator's name followed their intent onto it.
      expect(store.profiles[fresh!].metadata?.displayName).toBe("D1");
      expect(coreAuth.deleteAuthProfile).toHaveBeenCalledWith(
        expect.objectContaining({ profileId: "anthropic:d1-dead" }),
      );
    });

    it("never retires a LIVE origin row on an identity mismatch", async () => {
      const storePath = seedStore({
        version: 1,
        profiles: {
          "anthropic:default": {
            type: "oauth",
            provider: "anthropic",
            access: "old-access", // secret-scan-ok: synthetic fixture
            refresh: "live-refresh", // secret-scan-ok: synthetic fixture
            expires: Date.now() + 60_000,
          },
        },
      });
      wire({ "Bearer old-access": ["one@x.com", "u-old"], "*": ["two@x.com", "u-new"] }); // pii-ok: synthetic

      const { handleOnboardOAuthCallback } = await import(
      "../../runtime/src/agents/auth-profiles/oauth-callback.js"
    );
      const { handleOnboardOAuthStart } = await import("../../runtime/src/agents/auth-profiles/oauth-start.js");
      const started = await handleOnboardOAuthStart({
        provider: "anthropic",
        profileId: "anthropic:default",
      });
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      await handleOnboardOAuthCallback({
        sessionId: started.sessionId,
        callbackUrl: "test-auth-code",
        stateDir: paths.stateDir,
        log: log(),
      });

      const store = JSON.parse(fs.readFileSync(storePath, "utf-8"));
      // Signing into a different account from a working row's button must not
      // delete the working row: both survive.
      expect(store.profiles["anthropic:default"]).toBeTruthy();
      expect(Object.keys(store.profiles).length).toBe(2);
      expect(coreAuth.deleteAuthProfile).not.toHaveBeenCalled();
    });

    it("refuses to pass off a sign-in as ANOTHER connected account as a reconnect", async () => {
      // Several accounts, one browser: the operator reconnects D3 and the
      // sign-in page uses whichever account is active, here D1. Before, that
      // was reported as success, D1's card was renamed "D3", and the real D3
      // row was retired: the alert went away and the account it named was
      // gone. Now D1 keeps its name and its fresh credential, D3 stays exactly
      // as it was, and the operator is told which account the browser used.
      const storePath = seedStore({
        version: 1,
        profiles: {
          "anthropic:d1": {
            type: "oauth",
            provider: "anthropic",
            access: "d1-access", // secret-scan-ok: synthetic fixture
            refresh: "d1-refresh", // secret-scan-ok: synthetic fixture
            expires: Date.now() + 60_000,
            metadata: { displayName: "D1" },
          },
          "anthropic:d3": {
            type: "oauth",
            provider: "anthropic",
            access: "d3-access", // secret-scan-ok: synthetic fixture
            refresh: "d3-dead-refresh", // secret-scan-ok: synthetic fixture
            expires: Date.now() - 60_000,
            metadata: { displayName: "D3" },
          },
        },
        accounts: {
          "anthropic:d1": { provider: "anthropic", accountId: "u-one", email: "one@x.com" }, // pii-ok: synthetic
          "anthropic:d3": { provider: "anthropic", accountId: "u-three", email: "three@x.com" }, // pii-ok: synthetic
        },
        usageStats: {
          "anthropic:d3": {
            oauthRefreshFailure: { credentialHash: "h", kind: "terminal", attemptCount: 1, failedAt: Date.now() - 1_000 },
          },
        },
      });
      wire({ "*": ["one@x.com", "u-one"] }); // pii-ok: synthetic

      const { handleOnboardOAuthCallback } = await import(
        "../../runtime/src/agents/auth-profiles/oauth-callback.js"
      );
      const { handleOnboardOAuthStart } = await import("../../runtime/src/agents/auth-profiles/oauth-start.js");
      const started = await handleOnboardOAuthStart({ provider: "anthropic", profileId: "anthropic:d3" });
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      const result = await handleOnboardOAuthCallback({
        sessionId: started.sessionId,
        callbackUrl: "test-auth-code",
        stateDir: paths.stateDir,
        log: log(),
      });

      expect(result).toMatchObject({ ok: false, code: "other_account", wroteProfileId: "anthropic:d1" });
      if (result.ok) return;
      expect(result.error).toContain("Claude (D1)");
      expect(result.error).toContain("Claude (D3) was not reconnected");
      const store = JSON.parse(fs.readFileSync(storePath, "utf-8"));
      expect(store.profiles["anthropic:d1"].metadata.displayName).toBe("D1");
      expect(store.profiles["anthropic:d1"].access).toBe("new-access");
      expect(store.profiles["anthropic:d3"]).toMatchObject({ refresh: "d3-dead-refresh" }); // secret-scan-ok: synthetic
      expect(store.usageStats["anthropic:d3"].oauthRefreshFailure.kind).toBe("terminal");
      expect(coreAuth.deleteAuthProfile).not.toHaveBeenCalled();
    });

    it("rebinds the origin row when the incoming identity provably matches it", async () => {
      const storePath = seedStore({
        version: 1,
        profiles: {
          "anthropic:d1-dead": {
            type: "oauth",
            provider: "anthropic",
            access: "old-access", // secret-scan-ok: synthetic fixture
            refresh: "dead-refresh", // secret-scan-ok: synthetic fixture
            expires: Date.now() - 60_000,
          },
        },
        accounts: {
          "anthropic:d1-dead": { provider: "anthropic", accountId: "u-old", email: "one@x.com" }, // pii-ok: synthetic
        },
        usageStats: {
          "anthropic:d1-dead": {
            oauthRefreshFailure: {
              credentialHash: "h",
              kind: "terminal",
              attemptCount: 4,
              failedAt: Date.now() - 1_000,
            },
          },
        },
      });
      // Same account signs back in: every bearer resolves to the SAME identity.
      wire({ "*": ["one@x.com", "u-old"] }); // pii-ok: synthetic

      const { handleOnboardOAuthCallback } = await import(
      "../../runtime/src/agents/auth-profiles/oauth-callback.js"
    );
      const { handleOnboardOAuthStart } = await import("../../runtime/src/agents/auth-profiles/oauth-start.js");
      const started = await handleOnboardOAuthStart({
        provider: "anthropic",
        profileId: "anthropic:d1-dead",
      });
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      const result = await handleOnboardOAuthCallback({
        sessionId: started.sessionId,
        callbackUrl: "test-auth-code",
        stateDir: paths.stateDir,
        log: log(),
      });

      // The identity scan rebinds THAT row: same profile id, fresh credential.
      expect(result).toMatchObject({ ok: true, profileId: "anthropic:d1-dead", outcome: "reconnected", created: false });
      const store = JSON.parse(fs.readFileSync(storePath, "utf-8"));
      expect(Object.keys(store.profiles)).toEqual(["anthropic:d1-dead"]);
      expect(store.profiles["anthropic:d1-dead"].access).toBe("new-access");
      expect(coreAuth.deleteAuthProfile).not.toHaveBeenCalled();
      // The intent itself was threaded end to end: allocation saw the origin
      // row as the preferred id, not the hardcoded provider default.
      expect(coreAuth.upsertOAuthAccountProfileVaultBacked).toHaveBeenCalledWith(
        expect.objectContaining({ preferredProfileId: "anthropic:d1-dead" }),
      );
    });
  });
});
