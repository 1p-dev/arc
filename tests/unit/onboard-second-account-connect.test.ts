import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chooseOAuthProfileId } from "../../easyclaw/src/agents/auth-profiles/accounts.js";

// Second-subscription overwrite regression: a second, DIFFERENT Anthropic
// subscription connected while an identity-less `anthropic:default` exists must
// become its own profile and leave the first credential untouched. The identity-less state is exactly what
// the live tenant had: a credential written before account capture existed (or
// whose capture failed), so the accounts map has no entry to compare against.
// The connect path must backfill the existing profile's identity, see that the
// incoming account differs, and pick a derived profile id.

const paths = vi.hoisted(() => ({ root: "", canonicalDir: "", stateDir: "" }));
const coreAuth = vi.hoisted(() => ({
  loadAuthProfileStore: vi.fn(),
  refreshOAuthProfileWithLock: vi.fn(),
  resolveOAuthProfileCredential: vi.fn(),
  upsertAuthProfileAccount: vi.fn(),
  upsertOAuthAccountProfileVaultBacked: vi.fn(),
}));
const cliProjection = vi.hoisted(() => ({ provisionCliFromCanonical: vi.fn() }));

vi.mock("openclaw/plugin-sdk/provider-auth", () => coreAuth);
vi.mock("openclaw/plugin-sdk/claude-cli", () => cliProjection);
vi.mock("../../plugin/src/openclaw-paths.js", () => ({
  getCanonicalAuthDir: () => paths.canonicalDir,
  getConfigPath: () => `${paths.stateDir}/openclaw.json`,
  getStateDir: () => paths.stateDir,
  statePath: (...parts: string[]) => [paths.stateDir, ...parts].join("/"),
}));
vi.mock("../../plugin/src/auth-profiles-link.js", () => ({
  ensureAuthProfileSymlinks: vi.fn(),
  isAuthSingleStore: () => true,
}));
vi.mock("../../plugin/src/config-write.js", () => ({
  composeAgentsIntoConfig: (config: unknown) => config,
  mutateConfigFile: vi.fn(async () => true),
  SKIP_WRITE: Symbol("skip-write"),
}));
vi.mock("../../plugin/src/config-atomic-write.js", () => ({
  writeConfigAtomicSync: vi.fn(),
}));
vi.mock("../../plugin/src/gateway-loopback.js", () => ({
  withLoopbackGateway: vi.fn(),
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
  let killSpy: ReturnType<typeof vi.spyOn>;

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
        credential: Record<string, unknown> & { provider: string };
        account?: Record<string, unknown>;
      }) => {
        const storePath = path.join(paths.canonicalDir, "auth-profiles.json");
        const store = JSON.parse(fs.readFileSync(storePath, "utf-8"));
        const profileId = chooseOAuthProfileId({
          provider: input.credential.provider,
          account: input.account,
          preferredProfileId: input.preferredProfileId,
          store,
        });
        store.profiles[profileId] = input.credential;
        if (input.account) {
          store.accounts ??= {};
          store.accounts[profileId] = input.account;
        }
        fs.writeFileSync(storePath, JSON.stringify(store));
        return { profileId, credential: input.credential, store };
      },
    );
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

    const { handleOnboardOAuthCallback, handleOnboardOAuthStart } =
      await import("../../plugin/src/onboard-auth.js");
    const started = await handleOnboardOAuthStart({ provider: "anthropic" });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const result = await handleOnboardOAuthCallback({
      sessionId: started.sessionId,
      callbackUrl: "test-auth-code",
      stateDir: paths.stateDir,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });

    // The different account got its own derived profile id...
    expect(result).toEqual({ ok: true, profileId: "anthropic:u-new" });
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

    const { handleOnboardOAuthCallback, handleOnboardOAuthStart } =
      await import("../../plugin/src/onboard-auth.js");
    const started = await handleOnboardOAuthStart({ provider: "anthropic" });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const result = await handleOnboardOAuthCallback({
      sessionId: started.sessionId,
      callbackUrl: "test-auth-code",
      stateDir: paths.stateDir,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });

    expect(result).toEqual({ ok: true, profileId: "anthropic:default" });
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

    const { handleOnboardOAuthCallback, handleOnboardOAuthStart } =
      await import("../../plugin/src/onboard-auth.js");
    const started = await handleOnboardOAuthStart({ provider: "openai-codex" });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const result = await handleOnboardOAuthCallback({
      sessionId: started.sessionId,
      callbackUrl: "http://localhost:1455/auth/callback?code=test-code",
      stateDir: paths.stateDir,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });

    expect(result).toEqual({ ok: true, profileId: "openai-codex:membership-two" });
    const reloaded = JSON.parse(fs.readFileSync(storePath, "utf-8"));
    expect(reloaded.profiles["openai-codex:default"]).toEqual(firstCredential);
    expect(reloaded.profiles["openai-codex:membership-two"]).toMatchObject({
      type: "oauth",
      provider: "openai-codex",
      access: "second-access", // secret-scan-ok: synthetic fixture
    });
    expect(reloaded.accounts["openai-codex:default"].accountUserId).toBe("membership-one");
    expect(reloaded.accounts["openai-codex:membership-two"]).toMatchObject({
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

    const { handleOnboardOAuthCallback, handleOnboardOAuthStart } =
      await import("../../plugin/src/onboard-auth.js");
    const started = await handleOnboardOAuthStart({ provider: "xai" });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const result = await handleOnboardOAuthCallback({
      sessionId: started.sessionId,
      callbackUrl: "test-auth-code",
      stateDir: paths.stateDir,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });

    expect(result).toEqual({ ok: true, profileId: "xai:user-b" });
    const reloaded = JSON.parse(fs.readFileSync(storePath, "utf-8"));
    expect(reloaded.profiles["xai:default"]).toEqual(firstCredential);
    expect(reloaded.profiles["xai:user-b"]).toMatchObject({
      provider: "xai",
      access: "second-access", // secret-scan-ok: synthetic fixture
    });
    expect(reloaded.accounts["xai:user-b"]).toMatchObject({
      userId: "user-b",
      email: "b@example.test", // pii-ok: synthetic fixture
    });
  });
});
