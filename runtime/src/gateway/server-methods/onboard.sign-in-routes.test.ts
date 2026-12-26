import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";
import { clearDeviceSignInsForTests } from "../../agents/auth-profiles/device-sign-in.js";
import { pendingOAuthSessions } from "../../agents/auth-profiles/oauth-start.js";
import type { AuthProfileStore, OAuthCredential } from "../../agents/auth-profiles/types.js";
import { COPILOT_MODELS_METADATA_KEY, COPILOT_OAUTH_CLIENT_ID } from "../../agents/providers/github-copilot-api.js";
import { GATEWAY_CLIENT_IDS } from "../protocol/client-info.js";
import { ErrorCodes } from "../protocol/index.js";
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

/**
 * End-to-end tests of every interactive sign-in route through the REAL gateway
 * handlers (`onboard.oauth.start`, `onboard.oauth.callback`, `onboard.oauth.status`),
 * REAL core dispatchers, REAL bundled provider extensions (`anthropic`, `openai`,
 * `xai`, `github-copilot`), and REAL canonical auth-profile + config writes on a
 * temp state dir. Only external network (`fetch`), Vault encryption persistence,
 * and host CLI credential projection are stubbed so no host state is touched.
 */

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

type StoreVaultOAuthParams = { profileId: string; credential: OAuthCredential }; // secret-scan-ok: type definition

const vaultMocks = vi.hoisted(() => ({
  isVaultBacked: vi.fn((cred: { oauthRef?: unknown }) => Boolean(cred?.oauthRef)),
  resolve: vi.fn(async ({ profileId, credential }: { profileId: string; credential?: OAuthCredential }) => {
    if (credential && !("oauthRef" in credential && credential.oauthRef)) {
      return credential;
    }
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

const pollState = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const state = {
    callbacks: [] as Array<() => void>,
    /** Every device sign-in that ended, in order: the sign-in's own completion signal. */
    ended: [] as Array<{ status: string }>,
    /** Resolves once `ready()` holds: checked now and again after each poll is scheduled or a sign-in ends. */
    until(ready: () => boolean): Promise<void> {
      return new Promise((resolve) => {
        const check = () => {
          if (ready()) {
            listeners.delete(check);
            resolve();
          }
        };
        listeners.add(check);
        check();
      });
    },
    changed(): void {
      for (const listener of listeners) {
        listener();
      }
    },
    reset(): void {
      state.callbacks.length = 0;
      state.ended.length = 0;
      listeners.clear();
    },
  };
  return state;
});

vi.mock("../../agents/auth-profiles/device-sign-in.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/auth-profiles/device-sign-in.js")>();
  return {
    ...actual,
    liveDeviceSignInDeps: (
      ...args: Parameters<typeof actual.liveDeviceSignInDeps>
    ): ReturnType<typeof actual.liveDeviceSignInDeps> => {
      const live = actual.liveDeviceSignInDeps(...args);
      return {
        ...live,
        schedule: (run) => {
          pollState.callbacks.push(run);
          pollState.changed();
        },
        onEnd: (view, starter) => {
          try {
            live.onEnd?.(view, starter);
          } finally {
            pollState.ended.push(view);
            pollState.changed();
          }
        },
      };
    },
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

// The own-account hook (Player One AI, A-1201-11): each finished sign-in hands it the new account.
const ownAccountHook = vi.hoisted(() => ({
  afterChatUseMayHaveStarted: vi.fn(),
  isRoutableOwnChatAccountNow: vi.fn(() => false),
  ownChatAccountsOfProvider: vi.fn(() => []),
}));
vi.mock("../player-one-plans-own-account.js", () => ownAccountHook);

const foldFirstModelHook = vi.hoisted(() => ({
  notifyFoldFirstModelWatcher: vi.fn(),
}));
vi.mock("../../knowledge/fold-first-model-reindex.js", () => foldFirstModelHook);

const { onboardHandlers } = await import("./onboard.js");
const { accountBackfillAttempts, backfillAccountProfiles } =
  await import("../../agents/auth-profiles/account-identity.js");
const { checkOnboardStatus } = await import("../../agents/auth-profiles/onboard-status.js");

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

describe("onboard interactive sign-in routes (real handlers + bundled extensions)", () => {
  let rootDir: string;
  let prevStateDir: string | undefined;
  // `flushAuthCaches` and post-refresh side effects signal this process with
  // SIGUSR2. Intercept only self-SIGUSR2 so real OS signals never race with
  // Vitest worker teardown.
  const realKill = process.kill.bind(process);

  beforeEach(() => {
    vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: string | number) => {
      if (pid === process.pid && signal === "SIGUSR2") {
        return true;
      }
      return realKill(pid, signal);
    }) as typeof process.kill);
    prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "onboard-sign-in-routes-"));
    vaultState.paths.stateDir = path.join(rootDir, "state");
    vaultState.paths.canonicalDir = path.join(rootDir, "canonical-agent");
    fs.mkdirSync(vaultState.paths.stateDir, { recursive: true });
    fs.mkdirSync(vaultState.paths.canonicalDir, { recursive: true });
    fs.writeFileSync(path.join(vaultState.paths.stateDir, "1p.json"), "{}\n");
    process.env.PLAYER_ONE_STATE_DIR = vaultState.paths.stateDir;
    vaultState.stored.clear();
    pollState.reset();
    pendingOAuthSessions.clear();
    clearDeviceSignInsForTests();
    accountBackfillAttempts().clear();
    ownAccountHook.afterChatUseMayHaveStarted.mockClear();
    foldFirstModelHook.notifyFoldFirstModelWatcher.mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    pollState.reset();
    pendingOAuthSessions.clear();
    clearDeviceSignInsForTests();
    accountBackfillAttempts().clear();
    if (prevStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
    }
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "completes the Anthropic (Claude) start -> callback route end to end",
    async () => {
      const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "https://platform.claude.com/v1/oauth/token") {
          const rawBody = typeof init?.body === "string" ? init.body : "";
          const body = JSON.parse(rawBody) as Record<string, unknown>;
          expect(body.grant_type).toBe("authorization_code");
          expect(body.code).toBe("claude-code-123");
          expect(body.code_verifier).toBe(body.state);
          return Response.json({
            access_token: "claude-access-1", // secret-scan-ok: synthetic test token
            refresh_token: "claude-refresh-1", // secret-scan-ok: synthetic test token
            expires_in: 3600,
          });
        }
        if (url === "https://api.anthropic.com/api/oauth/profile") {
          return Response.json({
            account: {
              email: "claude@example.com", // pii-ok: synthetic fixture
              full_name: "Claude Tester",
              has_claude_max: true,
              uuid: "anth-uuid-1",
            },
            organization: {
              name: "Acme",
              rate_limit_tier: "default_claude_max_20x",
              organization_type: "claude_max",
              subscription_status: "active",
            },
          });
        }
        return new Response("unexpected url", { status: 404 });
      });
      vi.stubGlobal("fetch", fetchMock);

      const log = makeLogger();
      const broadcast = vi.fn();
      const startRespond = vi.fn();
      await onboardHandlers["onboard.oauth.start"]({
        params: { provider: "anthropic" },
        respond: startRespond,
        context: { broadcast, logGateway: log },
        client: null,
      } as never);

      expect(startRespond).toHaveBeenCalledWith(
        true,
        expect.objectContaining({
          flowType: "code",
          sessionId: expect.any(String),
          authUrl: expect.stringContaining("https://claude.ai/oauth/authorize"),
        }),
      );
      const { sessionId, authUrl } = startRespond.mock.calls[0][1] as { sessionId: string; authUrl: string };
      const state = new URL(authUrl).searchParams.get("state")!;

      const cbRespond = vi.fn();
      await onboardHandlers["onboard.oauth.callback"]({
        params: { sessionId, callbackUrl: `claude-code-123#${state}` },
        respond: cbRespond,
        context: { broadcast, logGateway: log },
        client: OPERATOR_CLIENT,
      } as never);

      expect(cbRespond).toHaveBeenCalledWith(true, {
        profileId: expect.stringMatching(/^anthropic:/),
        outcome: "connected",
      });
      const { profileId } = cbRespond.mock.calls[0][1] as { profileId: string };
      expect(broadcast).toHaveBeenCalledOnce();
      expect(foldFirstModelHook.notifyFoldFirstModelWatcher).toHaveBeenCalledWith("auth:providers.changed");
      expect(ownAccountHook.afterChatUseMayHaveStarted).toHaveBeenCalledExactlyOnceWith({
        profileId,
        wasRoutableForChat: false,
      });

      const store = readCanonicalStore();
      expect(store.profiles[profileId]).toMatchObject({ type: "oauth", provider: "anthropic" });
      expect(store.accounts?.[profileId]).toMatchObject({
        provider: "anthropic",
        email: "claude@example.com", // pii-ok: synthetic fixture
        plan: "max",
        planLabel: "Claude Max 20x",
        orgName: "Acme",
      });
    },
  );

  it("completes the OpenAI Codex (ChatGPT) start -> callback route and rejects state mismatch", async () => {
    const idToken = makeJwt({
      email: "chatgpt@example.com", // pii-ok: synthetic fixture
      name: "ChatGPT User",
      "https://api.openai.com/auth": {
        chatgpt_plan_type: "plus",
        chatgpt_account_id: "acct-codex-1",
        chatgpt_user_id: "user-codex-1",
        organizations: [{ title: "Acme Org", is_default: true }],
      },
    });
    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      expect(String(input)).toBe("https://auth.openai.com/oauth/token");
      const params =
        init?.body instanceof URLSearchParams
          ? init.body
          : new URLSearchParams(typeof init?.body === "string" ? init.body : "");
      expect(params.get("grant_type")).toBe("authorization_code");
      expect(params.get("code")).toBe("codex-code-456");
      expect(params.get("code_verifier")).toBeTruthy();
      return Response.json({
        access_token: "codex-access-1", // secret-scan-ok: synthetic test token
        refresh_token: "codex-refresh-1", // secret-scan-ok: synthetic test token
        id_token: idToken,
        expires_in: 3600,
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const log = makeLogger();
    const broadcast = vi.fn();

    // First verify state mismatch is rejected and consumes the session.
    const badStart = vi.fn();
    await onboardHandlers["onboard.oauth.start"]({
      params: { provider: "openai-codex" },
      respond: badStart,
      context: { broadcast, logGateway: log },
      client: null,
    } as never);
    const badSessionId = (badStart.mock.calls[0][1] as { sessionId: string }).sessionId;
    const badCb = vi.fn();
    await onboardHandlers["onboard.oauth.callback"]({
      params: { sessionId: badSessionId, callbackUrl: "http://localhost:1455/auth/callback?code=x&state=wrong" },
      respond: badCb,
      context: { broadcast, logGateway: log },
      client: OPERATOR_CLIENT,
    } as never);
    expect(badCb).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ code: "onboard_oauth_failed", details: { reason: "state_mismatch" } }),
    );
    expect(fetchMock).not.toHaveBeenCalled();

    // Now run the full happy path.
    const startRespond = vi.fn();
    await onboardHandlers["onboard.oauth.start"]({
      params: { provider: "openai-codex" },
      respond: startRespond,
      context: { broadcast, logGateway: log },
      client: null,
    } as never);
    const { sessionId, authUrl } = startRespond.mock.calls[0][1] as {
      sessionId: string;
      authUrl: string;
      flowType: string;
    };
    const parsed = new URL(authUrl);
    expect(parsed.origin + parsed.pathname).toBe("https://auth.openai.com/oauth/authorize");
    expect(parsed.searchParams.get("originator")).toBe("pi");
    const state = parsed.searchParams.get("state")!;

    const cbRespond = vi.fn();
    await onboardHandlers["onboard.oauth.callback"]({
      params: {
        sessionId,
        callbackUrl: `http://localhost:1455/auth/callback?code=codex-code-456&state=${state}`,
      },
      respond: cbRespond,
      context: { broadcast, logGateway: log },
      client: OPERATOR_CLIENT,
    } as never);

    expect(cbRespond).toHaveBeenCalledWith(true, {
      profileId: expect.stringMatching(/^openai-codex:/),
      outcome: "connected",
    });
    const { profileId } = cbRespond.mock.calls[0][1] as { profileId: string };
    expect(broadcast).toHaveBeenCalledOnce();

    const store = readCanonicalStore();
    expect(store.accounts?.[profileId]).toMatchObject({
      provider: "openai-codex",
      email: "chatgpt@example.com", // pii-ok: synthetic fixture
      plan: "plus",
      planLabel: "ChatGPT Plus",
      orgName: "Acme Org",
      accountId: "acct-codex-1",
    });
  });

  it("completes the xAI start (OIDC discovery) -> callback route end to end", async () => {
    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "https://auth.x.ai/.well-known/openid-configuration") {
        return Response.json({
          authorization_endpoint: "https://accounts.x.ai/oauth2/auth",
          token_endpoint: "https://accounts.x.ai/oauth2/token",
        });
      }
      if (url === "https://accounts.x.ai/oauth2/token") {
        const body = init?.body as URLSearchParams;
        expect(body.get("code")).toBe("xai-code-789");
        expect(body.get("code_verifier")).toBeTruthy();
        expect(body.get("code_challenge")).toBeTruthy();
        expect(body.get("code_challenge_method")).toBe("S256");
        return Response.json({
          access_token: "xai-access-1", // secret-scan-ok: synthetic test token
          refresh_token: "xai-refresh-1", // secret-scan-ok: synthetic test token
          expires_in: 3600,
        });
      }
      if (url === "https://auth.x.ai/oauth2/userinfo") {
        return Response.json({
          sub: "xai-user-42",
          email: "grok@example.com", // pii-ok: synthetic fixture
          name: "Grok Tester",
        });
      }
      return new Response("unexpected url", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const log = makeLogger();
    const broadcast = vi.fn();
    const startRespond = vi.fn();
    await onboardHandlers["onboard.oauth.start"]({
      params: { provider: "xai" },
      respond: startRespond,
      context: { broadcast, logGateway: log },
      client: null,
    } as never);

    expect(startRespond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({
        flowType: "code",
        authUrl: expect.stringContaining("https://accounts.x.ai/oauth2/auth"),
      }),
    );
    const { sessionId } = startRespond.mock.calls[0][1] as { sessionId: string };

    const cbRespond = vi.fn();
    await onboardHandlers["onboard.oauth.callback"]({
      params: { sessionId, callbackUrl: "xai-code-789" },
      respond: cbRespond,
      context: { broadcast, logGateway: log },
      client: OPERATOR_CLIENT,
    } as never);

    expect(cbRespond).toHaveBeenCalledWith(true, {
      profileId: expect.stringMatching(/^xai:/),
      outcome: "connected",
    });
    const { profileId } = cbRespond.mock.calls[0][1] as { profileId: string };
    expect(broadcast).toHaveBeenCalledOnce();

    const store = readCanonicalStore();
    expect(store.accounts?.[profileId]).toMatchObject({
      provider: "xai",
      userId: "xai-user-42",
      email: "grok@example.com", // pii-ok: synthetic fixture
      name: "Grok Tester",
    });
  });

  it("completes the GitHub Copilot device sign-in start -> poll -> status route end to end", async () => {
    const DEVICE_CODE = "copilot-secret-device-code-999";
    let pollCount = 0;
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url === "https://github.com/login/device/code") {
        return Response.json({
          device_code: DEVICE_CODE,
          user_code: "ABCD-1234",
          verification_uri: "https://github.com/login/device",
          expires_in: 900,
          interval: 5,
        });
      }
      if (url === "https://github.com/login/oauth/access_token") {
        pollCount += 1;
        if (pollCount === 1) {
          return Response.json({ error: "authorization_pending" });
        }
        return Response.json({
          access_token: "ghu_copilot_test_access", // secret-scan-ok: synthetic test token
          refresh_token: "ghr_copilot_test_refresh", // secret-scan-ok: synthetic test token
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
      if (url === "https://api.github.com/user") {
        return Response.json({ id: 583231, login: "octocat" });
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
      return new Response("unexpected url", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const log = makeLogger();
    const broadcast = vi.fn();
    const startRespond = vi.fn();
    await onboardHandlers["onboard.oauth.start"]({
      params: { provider: "github-copilot" },
      respond: startRespond,
      context: { broadcast, logGateway: log },
      client: null,
    } as never);

    expect(startRespond).toHaveBeenCalledWith(true, {
      authUrl: "https://github.com/login/device",
      sessionId: expect.any(String),
      flowType: "device",
      userCode: "ABCD-1234",
      expiresAt: expect.any(Number),
    });
    expect(JSON.stringify(startRespond.mock.calls)).not.toContain(DEVICE_CODE);
    const { sessionId } = startRespond.mock.calls[0][1] as { sessionId: string };

    // First poll: still pending.
    expect(pollState.callbacks).toHaveLength(1);
    pollState.callbacks.shift()?.();
    await pollState.until(() => pollState.callbacks.length === 1);

    const pendingStatus = vi.fn();
    await onboardHandlers["onboard.oauth.status"]({
      params: { sessionId },
      respond: pendingStatus,
      context: { broadcast, logGateway: log },
      client: null,
    } as never);
    expect(pendingStatus).toHaveBeenCalledWith(true, expect.objectContaining({ status: "pending" }));

    // Second poll: approved -> validated -> stored.
    pollState.callbacks.shift()?.();
    // Wait for the sign-in to end, not for a clock: it ends after the broadcast and every write.
    await pollState.until(() => pollState.ended.length === 1);
    expect(broadcast).toHaveBeenCalledOnce();

    const doneStatus = vi.fn();
    await onboardHandlers["onboard.oauth.status"]({
      params: { sessionId },
      respond: doneStatus,
      context: { broadcast, logGateway: log },
      client: null,
    } as never);
    expect(doneStatus).toHaveBeenCalledWith(
      true,
      expect.objectContaining({
        sessionId,
        status: "done",
        login: "octocat",
        profileId: expect.stringMatching(/^github-copilot:/),
      }),
    );
    expect(JSON.stringify(doneStatus.mock.calls)).not.toContain(DEVICE_CODE);

    const { profileId } = doneStatus.mock.calls[0][1] as { profileId: string };
    expect(foldFirstModelHook.notifyFoldFirstModelWatcher).toHaveBeenCalledWith("auth:providers.changed");
    expect(ownAccountHook.afterChatUseMayHaveStarted).toHaveBeenCalledExactlyOnceWith({
      profileId,
      wasRoutableForChat: false,
    });
    const store = readCanonicalStore();
    expect(store.profiles[profileId]).toMatchObject({
      type: "oauth",
      provider: "github-copilot",
      clientId: COPILOT_OAUTH_CLIENT_ID,
      metadata: expect.objectContaining({ [COPILOT_MODELS_METADATA_KEY]: "gpt-4.1" }),
    });
    expect(store.accounts?.[profileId]).toMatchObject({
      provider: "github-copilot",
      name: "octocat",
      userId: "583231",
      plan: "free_limited_copilot",
    });
    expect(log.info).toHaveBeenCalledWith(
      `evt=copilot-account-facts-changed profile=${profileId} facts=${COPILOT_MODELS_METADATA_KEY},paidExtra`,
    );
  });

  it("rejects an unsupported provider cleanly through onboard.oauth.start", async () => {
    const respond = vi.fn();
    await onboardHandlers["onboard.oauth.start"]({
      params: { provider: "unknown-provider" },
      respond,
      context: { broadcast: vi.fn(), logGateway: makeLogger() },
      client: null,
    } as never);
    expect(respond).toHaveBeenCalledWith(false, undefined, {
      code: "onboard_oauth_failed",
      message: "Unsupported OAuth provider: unknown-provider",
      details: { reason: "start_failed" },
    });
  });

  it("matches base behavior on custom provider rows (no identity backfill and refresh_not_supported)", async () => {
    const codexJwt = makeJwt({
      "https://api.openai.com/auth": {
        chatgpt_plan_type: "plus",
        chatgpt_account_id: "acct-custom-codex-1",
        chatgpt_user_id: "user-custom-codex-1",
      },
      "https://api.openai.com/profile": {
        email: "custom-codex@example.com", // pii-ok: synthetic fixture
      },
    });
    const authPath = path.join(vaultState.paths.canonicalDir, "auth-profiles.json");
    fs.mkdirSync(vaultState.paths.canonicalDir, { recursive: true });
    fs.writeFileSync(
      authPath,
      JSON.stringify(
        {
          version: 1,
          profiles: {
            "my-claude:default": {
              type: "oauth",
              provider: "my-claude",
              access: "sk-ant-oat01-custom-access-1", // secret-scan-ok: synthetic test token
              refresh: "sk-ant-ort01-custom-refresh-1", // secret-scan-ok: synthetic test token
              expires: Date.now() - 60_000,
            },
            "my-chatgpt:default": {
              type: "oauth",
              provider: "my-chatgpt",
              access: codexJwt,
              refresh: "rt-custom-codex-1", // secret-scan-ok: synthetic test token
              expires: Date.now() - 60_000,
            },
          },
        },
        null,
        2,
      ),
    );

    const fetchMock = vi.fn(async () => new Response("unexpected", { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);

    const log = makeLogger();
    const status = checkOnboardStatus(vaultState.paths.stateDir);
    await backfillAccountProfiles(vaultState.paths.stateDir, status, log);
    expect(readCanonicalStore().accounts?.["my-claude:default"]).toBeUndefined();
    expect(readCanonicalStore().accounts?.["my-chatgpt:default"]).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();

    for (const [provider, profileId] of [
      ["my-claude", "my-claude:default"],
      ["my-chatgpt", "my-chatgpt:default"],
    ] as const) {
      const refreshRespond = vi.fn();
      await onboardHandlers["onboard.oauth.refresh"]({
        params: { provider, profileId },
        respond: refreshRespond,
        context: { broadcast: vi.fn(), logGateway: log },
        client: null,
      } as never);
      expect(refreshRespond).toHaveBeenCalledWith(
        false,
        undefined,
        expect.objectContaining({
          code: "oauth_refresh_failed",
          message: `OAuth refresh is not supported for provider ${provider}`,
        }),
      );
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses onboard.oauth.callback from a non-operator caller", async () => {
    const respond = vi.fn();
    await onboardHandlers["onboard.oauth.callback"]({
      params: { sessionId: "session-1", callbackUrl: "code-1" },
      respond,
      context: { broadcast: vi.fn(), logGateway: makeLogger() },
      client: null,
    } as never);
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({
        code: ErrorCodes.INVALID_REQUEST,
        message: expect.stringContaining("Only the operator"),
      }),
    );
  });
});
