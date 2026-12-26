import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";
import { collectAccountProfile, providerSupportsAccountIdentity } from "../../agents/auth-profiles/account-identity.js";
import { clearDeviceSignInsForTests } from "../../agents/auth-profiles/device-sign-in.js";
import { pendingOAuthSessions } from "../../agents/auth-profiles/oauth-start.js";
import type { AuthProfileStore, OAuthCredential, ResolvedOAuthCredential } from "../../agents/auth-profiles/types.js";
import { exchangeProviderOAuthCredential } from "../../agents/provider-oauth-refresh.js";
import { COPILOT_MODELS_METADATA_KEY, COPILOT_OAUTH_CLIENT_ID } from "../../agents/providers/github-copilot-api.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { loginChutes } from "../../plugin-sdk/provider-auth-login.js";
import {
  clearProviderRuntimeHookCache,
  fetchProviderAccountIdentityWithPlugin,
  providerSupportsAccountIdentityWithPlugin,
  refreshProviderOAuthCredentialWithPlugin,
  resolveProviderDeviceSignInWithPlugin,
  resolveProviderWebOAuthWithPlugin,
} from "../../plugins/provider-runtime.js";
/**
 * Regression proof (provider untangle step 1, review finding carried forward from step 3):
 * even on installs with `plugins.enabled: false` or with every moved provider plugin
 * (`anthropic`, `openai`, `xai`, `github-copilot`, `chutes`, `kimi`, `openrouter`) disabled
 * and denied in `1p.json` (and when that config is passed directly to `provider-runtime`),
 * every sign-in route (web OAuth start/callback, device sign-in start/status, account
 * identity, OAuth refresh, and Chutes login) works identically to core.
 */
import { GATEWAY_CLIENT_IDS } from "../protocol/client-info.js";
import type { GatewayClient } from "./types.js";

const OPERATOR_CLIENT = {
  connect: {
    role: "operator",
    scopes: ["operator.admin", "operator.write", "operator.read"],
    client: {
      id: GATEWAY_CLIENT_IDS.CONTROL_UI,
      displayName: "Player One",
      version: "1",
      platform: "test",
      mode: "ui",
    },
  },
} as unknown as GatewayClient;

type StoreVaultOAuthParams = { profileId: string; credential: OAuthCredential }; // secret-scan-ok: type definition

const vaultState = vi.hoisted(() => ({
  stored: new Map<string, OAuthCredential>(),
  paths: { stateDir: "", canonicalDir: "" },
}));

vi.mock("../../canon/paths.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../canon/paths.js")>()),
  resolvePlayerOneStateDir: () => vaultState.paths.stateDir,
  resolvePlayerOneConfigPath: () => path.join(vaultState.paths.stateDir, "1p.json"),
  resolvePlayerOneCanonicalAuthDir: () => vaultState.paths.canonicalDir,
}));

const vaultMocks = vi.hoisted(() => ({
  isVaultBacked: vi.fn((cred: { oauthRef?: unknown }) => Boolean(cred?.oauthRef)),
  resolve: vi.fn(async ({ profileId }: { profileId: string }) => {
    const cred = vaultState.stored.get(profileId);
    if (!cred) {
      throw new Error(`vault missing ${profileId}`);
    }
    return cred;
  }),
  rotate: vi.fn(),
  store: vi.fn(async (params: StoreVaultOAuthParams) => {
    const { profileId, credential: storedCred } = params;
    vaultState.stored.set(profileId, storedCred);
    const ref = { source: "vault" as const, provider: "player-one", id: `item:${profileId}` };
    const { access: _access, refresh: _refresh, ...publicCredential } = storedCred;
    return {
      credential: { ...publicCredential, oauthRef: ref },
      item: { id: ref.id },
      ref,
    };
  }),
}));

vi.mock("../../vault/oauth-credentials.js", () => ({
  isVaultBackedOAuthCredential: vaultMocks.isVaultBacked, // secret-scan-ok: mock binding
  resolveOAuthCredential: vaultMocks.resolve, // secret-scan-ok: mock binding
  rotateOAuthCredential: vaultMocks.rotate, // secret-scan-ok: mock binding
  storeOAuthCredential: vaultMocks.store, // secret-scan-ok: mock binding
}));

const pollState = vi.hoisted(() => ({
  callbacks: [] as Array<() => void>,
}));

vi.mock("../../agents/auth-profiles/device-sign-in.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/auth-profiles/device-sign-in.js")>();
  return {
    ...actual,
    liveDeviceSignInDeps: (
      ...args: Parameters<typeof actual.liveDeviceSignInDeps>
    ): ReturnType<typeof actual.liveDeviceSignInDeps> => ({
      ...actual.liveDeviceSignInDeps(...args),
      schedule: (run) => {
        pollState.callbacks.push(run);
      },
    }),
  };
});

vi.mock("../../agents/auth-profiles/symlinks.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/symlinks.js")>()),
  ensureAuthProfileSymlinks: vi.fn(),
  isAuthSingleStore: () => true,
}));

vi.mock("../../agents/auth-profiles/external-cli-sync.js", () => ({
  syncExternalCliCredentials: vi.fn(() => false),
}));

vi.mock("../../agents/auth-profiles/cli-projection.js", () => ({
  projectCliCredentials: vi.fn(async () => {}),
}));

const { onboardHandlers } = await import("./onboard.js");

const MOVED_PLUGIN_IDS = ["anthropic", "openai", "xai", "github-copilot", "chutes", "kimi", "openrouter"] as const;

const PLUGINS_GLOBALLY_DISABLED: PlayerOneConfig = {
  plugins: {
    enabled: false,
  },
};

const ALL_MOVED_PLUGINS_DISABLED: PlayerOneConfig = {
  plugins: {
    enabled: true,
    deny: [...MOVED_PLUGIN_IDS],
    entries: Object.fromEntries(MOVED_PLUGIN_IDS.map((id) => [id, { enabled: false }])),
  },
};

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig`;
}

function makeLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

function readCanonicalStore(): AuthProfileStore & { accounts?: Record<string, Record<string, unknown>> } {
  const storePath = path.join(vaultState.paths.canonicalDir, "auth-profiles.json");
  return JSON.parse(fs.readFileSync(storePath, "utf8")) as AuthProfileStore & {
    accounts?: Record<string, Record<string, unknown>>;
  };
}

function expiredCred(provider: string, extra?: Partial<ResolvedOAuthCredential>): ResolvedOAuthCredential {
  return {
    type: "oauth",
    provider,
    access: "old-access",
    refresh: "old-refresh",
    expires: Date.now() - 60_000,
    ...extra,
  };
}

function createDisabledSignInFetchMock(idToken: string) {
  return vi.fn(async (input: string | URL) => {
    const url = String(input);
    if (url === "https://platform.claude.com/v1/oauth/token") {
      return Response.json({
        access_token: "claude-off-access", // secret-scan-ok: synthetic test token
        refresh_token: "claude-off-refresh", // secret-scan-ok: synthetic test token
        expires_in: 3600,
      });
    }
    if (url === "https://api.anthropic.com/api/oauth/profile") {
      return Response.json({
        account: {
          email: "claude-off@example.com", // pii-ok: synthetic fixture
          has_claude_pro: true,
          uuid: "anth-off-1",
        },
        organization: { organization_type: "claude_pro" },
      });
    }
    if (url === "https://auth.openai.com/oauth/token") {
      return Response.json({
        access_token: "codex-off-access", // secret-scan-ok: synthetic test token
        refresh_token: "codex-off-refresh", // secret-scan-ok: synthetic test token
        id_token: idToken,
        expires_in: 3600,
      });
    }
    if (url === "https://auth.x.ai/.well-known/openid-configuration") {
      return Response.json({
        authorization_endpoint: "https://accounts.x.ai/oauth2/auth",
        token_endpoint: "https://accounts.x.ai/oauth2/token",
      });
    }
    if (url === "https://accounts.x.ai/oauth2/token") {
      return Response.json({
        access_token: "xai-off-access", // secret-scan-ok: synthetic test token
        refresh_token: "xai-off-refresh", // secret-scan-ok: synthetic test token
        expires_in: 3600,
      });
    }
    if (url === "https://auth.x.ai/oauth2/userinfo") {
      return Response.json({
        sub: "xai-off-1",
        email: "xai-off@example.com", // pii-ok: synthetic fixture
      });
    }
    if (url === "https://github.com/login/device/code") {
      return Response.json({
        device_code: "gh-off-device-code",
        user_code: "OFF1-2345",
        verification_uri: "https://github.com/login/device",
        expires_in: 900,
        interval: 5,
      });
    }
    if (url === "https://github.com/login/oauth/access_token") {
      return Response.json({
        access_token: "ghu_off_access", // secret-scan-ok: synthetic test token
        refresh_token: "ghr_off_refresh", // secret-scan-ok: synthetic test token
        expires_in: 28_800,
      });
    }
    if (url === "https://api.github.com/copilot_internal/user") {
      return Response.json({
        id: 583231,
        login: "octocat",
        copilot_plan: "individual",
        chat_enabled: true,
        access_type_sku: "free_limited_copilot",
        endpoints: { api: "https://api.individual.githubcopilot.com" },
      });
    }
    if (url === "https://api.github.com/copilot_internal/v2/token") {
      return Response.json({
        token: "tid=off;proxy-ep=proxy.individual.githubcopilot.com;", // secret-scan-ok: synthetic test token
        expires_at: Math.floor(Date.now() / 1000) + 3600,
      });
    }
    if (url === "https://api.individual.githubcopilot.com/models") {
      return Response.json({
        data: [
          {
            id: "gpt-4.1",
            policy: { state: "enabled" },
            billing: {
              restricted_to: ["free"],
              token_prices: { default: { input_price: 0, output_price: 0 } },
            },
          },
        ],
      });
    }
    if (url === "https://api.chutes.ai/idp/token") {
      return Response.json({
        access_token: "chutes-off-access", // secret-scan-ok: synthetic test token
        refresh_token: "chutes-off-refresh", // secret-scan-ok: synthetic test token
        expires_in: 3600,
      });
    }
    if (url === "https://api.chutes.ai/idp/userinfo") {
      return Response.json({ username: "chutes-off-user", sub: "chutes-off-sub" });
    }
    if (url === "https://auth.kimi.com/api/oauth/token") {
      return Response.json({
        access_token: "kimi-off-access", // secret-scan-ok: synthetic test token
        refresh_token: "kimi-off-refresh", // secret-scan-ok: synthetic test token
        expires_in: 900,
      });
    }
    return new Response(`unexpected url: ${url}`, { status: 404 });
  });
}

describe.each([
  { label: "plugins.enabled: false", config: PLUGINS_GLOBALLY_DISABLED },
  { label: "every moved provider plugin disabled and denied", config: ALL_MOVED_PLUGINS_DISABLED },
])("sign-in, identity, and refresh with $label", ({ config }) => {
  let rootDir: string;
  let prevStateDir: string | undefined;
  const onSigusr2 = vi.fn();
  const idToken = makeJwt({
    email: "codex-disabled@example.com", // pii-ok: synthetic fixture
    name: "Codex User",
    "https://api.openai.com/auth": {
      chatgpt_plan_type: "plus",
      chatgpt_account_id: "acct-codex-off",
    },
  });

  beforeAll(() => {
    clearProviderRuntimeHookCache();
    process.on("SIGUSR2", onSigusr2);
  });

  afterAll(() => {
    clearProviderRuntimeHookCache();
    process.off("SIGUSR2", onSigusr2);
  });

  beforeEach(() => {
    onSigusr2.mockClear();
    prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "onboard-plugins-disabled-"));
    vaultState.paths.stateDir = path.join(rootDir, "state");
    vaultState.paths.canonicalDir = path.join(rootDir, "canonical-agent");
    fs.mkdirSync(vaultState.paths.stateDir, { recursive: true });
    fs.mkdirSync(vaultState.paths.canonicalDir, { recursive: true });
    fs.writeFileSync(path.join(vaultState.paths.stateDir, "1p.json"), `${JSON.stringify(config, null, 2)}\n`);
    process.env.PLAYER_ONE_STATE_DIR = vaultState.paths.stateDir;
    vaultState.stored.clear();
    pollState.callbacks.length = 0;
    pendingOAuthSessions.clear();
    clearDeviceSignInsForTests();
    vi.stubGlobal("fetch", createDisabledSignInFetchMock(idToken));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    pollState.callbacks.length = 0;
    pendingOAuthSessions.clear();
    clearDeviceSignInsForTests();
    if (prevStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
    }
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "keeps Anthropic web OAuth, identity, and refresh working through real handlers",
    async () => {
      const log = makeLogger();
      const broadcast = vi.fn();

      const anthStart = vi.fn();
      await onboardHandlers["onboard.oauth.start"]({
        params: { provider: "anthropic" },
        respond: anthStart,
        context: { broadcast, logGateway: log },
        client: null,
      } as never);
      const anthPayload = anthStart.mock.calls[0][1] as { sessionId: string; authUrl: string };
      const anthState = new URL(anthPayload.authUrl).searchParams.get("state")!;
      const anthCb = vi.fn();
      await onboardHandlers["onboard.oauth.callback"]({
        params: { sessionId: anthPayload.sessionId, callbackUrl: `code-anth#${anthState}` },
        respond: anthCb,
        context: { broadcast, logGateway: log },
        client: OPERATOR_CLIENT,
      } as never);
      expect(anthCb).toHaveBeenCalledWith(true, expect.objectContaining({ outcome: "connected" }));

      expect(await providerSupportsAccountIdentity("anthropic")).toBe(true);
      expect(await collectAccountProfile({ provider: "anthropic", access: "tok" })).toMatchObject({
        email: "claude-off@example.com", // pii-ok: synthetic fixture
        planLabel: "Claude Pro",
      });
      await expect(exchangeProviderOAuthCredential({ credential: expiredCred("anthropic") })).resolves.toMatchObject({
        access: "claude-off-access",
      });
      expect(resolveProviderWebOAuthWithPlugin({ provider: "anthropic", config })).toBeDefined();
      expect(providerSupportsAccountIdentityWithPlugin({ provider: "anthropic", config })).toBe(true);
      await expect(
        refreshProviderOAuthCredentialWithPlugin({
          provider: "anthropic",
          config,
          context: expiredCred("anthropic"),
        }),
      ).resolves.toMatchObject({ access: "claude-off-access" });
    },
  );

  it("keeps OpenAI Codex and xAI web OAuth, identity, and refresh working through real handlers", async () => {
    const log = makeLogger();
    const broadcast = vi.fn();

    const codexStart = vi.fn();
    await onboardHandlers["onboard.oauth.start"]({
      params: { provider: "openai-codex" },
      respond: codexStart,
      context: { broadcast, logGateway: log },
      client: null,
    } as never);
    const codexPayload = codexStart.mock.calls[0][1] as { sessionId: string; authUrl: string };
    const codexState = new URL(codexPayload.authUrl).searchParams.get("state")!;
    const codexCb = vi.fn();
    await onboardHandlers["onboard.oauth.callback"]({
      params: {
        sessionId: codexPayload.sessionId,
        callbackUrl: `http://localhost:1455/auth/callback?code=code-codex&state=${codexState}`,
      },
      respond: codexCb,
      context: { broadcast, logGateway: log },
      client: OPERATOR_CLIENT,
    } as never);
    expect(codexCb).toHaveBeenCalledWith(true, expect.objectContaining({ outcome: "connected" }));

    const xaiStart = vi.fn();
    await onboardHandlers["onboard.oauth.start"]({
      params: { provider: "xai" },
      respond: xaiStart,
      context: { broadcast, logGateway: log },
      client: null,
    } as never);
    const xaiPayload = xaiStart.mock.calls[0][1] as { sessionId: string };
    const xaiCb = vi.fn();
    await onboardHandlers["onboard.oauth.callback"]({
      params: { sessionId: xaiPayload.sessionId, callbackUrl: "code-xai" },
      respond: xaiCb,
      context: { broadcast, logGateway: log },
      client: OPERATOR_CLIENT,
    } as never);
    expect(xaiCb).toHaveBeenCalledWith(true, expect.objectContaining({ outcome: "connected" }));

    expect(await providerSupportsAccountIdentity("openai-codex")).toBe(true);
    expect(await providerSupportsAccountIdentity("xai")).toBe(true);
    expect(await collectAccountProfile({ provider: "openai-codex", idToken })).toMatchObject({
      email: "codex-disabled@example.com", // pii-ok: synthetic fixture
      planLabel: "ChatGPT Plus",
    });
    expect(await collectAccountProfile({ provider: "xai", access: "tok" })).toMatchObject({
      userId: "xai-off-1",
      email: "xai-off@example.com", // pii-ok: synthetic fixture
    });
    await expect(exchangeProviderOAuthCredential({ credential: expiredCred("openai-codex") })).resolves.toMatchObject({
      access: "codex-off-access",
    });
    await expect(exchangeProviderOAuthCredential({ credential: expiredCred("xai") })).resolves.toMatchObject({
      access: "xai-off-access",
    });
    expect(resolveProviderWebOAuthWithPlugin({ provider: "openai-codex", config })).toBeDefined();
    expect(resolveProviderWebOAuthWithPlugin({ provider: "xai", config })).toBeDefined();
    expect(providerSupportsAccountIdentityWithPlugin({ provider: "openai-codex", config })).toBe(true);
    expect(providerSupportsAccountIdentityWithPlugin({ provider: "xai", config })).toBe(true);
    expect(
      await fetchProviderAccountIdentityWithPlugin({
        provider: "openai-codex",
        config,
        context: { provider: "openai-codex", idToken },
      }),
    ).toMatchObject({ account: { email: "codex-disabled@example.com" }, mergeExisting: true }); // pii-ok: synthetic fixture
  });

  it("keeps GitHub Copilot device sign-in and OAuth refresh working through real handlers", async () => {
    const log = makeLogger();
    const broadcast = vi.fn();

    const ghStart = vi.fn();
    await onboardHandlers["onboard.oauth.start"]({
      params: { provider: "github-copilot" },
      respond: ghStart,
      context: { broadcast, logGateway: log },
      client: null,
    } as never);
    const ghPayload = ghStart.mock.calls[0][1] as { sessionId: string; flowType: string };
    expect(ghPayload.flowType).toBe("device");
    pollState.callbacks.shift()?.();
    // The poll, token exchange and profile write all finish before the broadcast, which can take
    // longer than waitFor's one-second default on a busy machine.
    await vi.waitFor(() => expect(broadcast).toHaveBeenCalledTimes(1), { timeout: 20_000, interval: 20 });
    const ghStatus = vi.fn();
    await onboardHandlers["onboard.oauth.status"]({
      params: { sessionId: ghPayload.sessionId },
      respond: ghStatus,
      context: { broadcast, logGateway: log },
      client: null,
    } as never);
    expect(ghStatus).toHaveBeenCalledWith(true, expect.objectContaining({ status: "done", login: "octocat" }));

    const ghProfileId = (ghStatus.mock.calls[0][1] as { profileId: string }).profileId;
    const store = readCanonicalStore();
    expect(store.profiles[ghProfileId]).toMatchObject({
      metadata: expect.objectContaining({ [COPILOT_MODELS_METADATA_KEY]: "gpt-4.1" }),
    });

    await expect(
      exchangeProviderOAuthCredential({
        credential: expiredCred("github-copilot", { clientId: COPILOT_OAUTH_CLIENT_ID }),
      }),
    ).resolves.toMatchObject({ access: "ghu_off_access" });
    await expect(exchangeProviderOAuthCredential({ credential: expiredCred("github-copilot") })).resolves.toMatchObject(
      { access: "tid=off;proxy-ep=proxy.individual.githubcopilot.com;" },
    );
    expect(resolveProviderDeviceSignInWithPlugin({ provider: "github-copilot", config })).toBeDefined();
  });

  it("keeps Chutes, Kimi, OpenRouter OAuth refresh and Chutes login working", async () => {
    const fetchMock = createDisabledSignInFetchMock(idToken);
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      exchangeProviderOAuthCredential({ credential: expiredCred("chutes", { clientId: "cid_test" }) }),
    ).resolves.toMatchObject({ access: "chutes-off-access" });
    await expect(exchangeProviderOAuthCredential({ credential: expiredCred("kimi-coding") })).resolves.toMatchObject({
      access: "kimi-off-access",
    });
    await expect(exchangeProviderOAuthCredential({ credential: expiredCred("openrouter") })).resolves.toMatchObject({
      access: "old-access",
      refresh: "old-refresh",
    });

    let capturedState = "";
    const chutesCreds = await loginChutes({
      app: { clientId: "cid_test", redirectUri: "http://127.0.0.1:1456/oauth-callback", scopes: ["openid"] },
      manual: true,
      onAuth: async ({ url }) => {
        capturedState = new URL(url).searchParams.get("state") ?? "";
      },
      onPrompt: async () => `?code=code-chutes&state=${capturedState}`,
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(chutesCreds).toMatchObject({ access: "chutes-off-access", email: "chutes-off-user" });

    await expect(
      refreshProviderOAuthCredentialWithPlugin({
        provider: "chutes",
        config,
        context: expiredCred("chutes", { clientId: "cid_test" }),
      }),
    ).resolves.toMatchObject({ access: "chutes-off-access" });
  });
});
