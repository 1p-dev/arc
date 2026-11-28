import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { textFromUnknown } from "../../shared/unknown-text.js";
import { StaticVaultKeyProvider } from "../../vault/key-provider.js";
import { VaultAccessDeniedError, VaultService } from "../../vault/service.js";
import { VaultStore } from "../../vault/store.js";
import { saveUserPromptVaultCredential } from "../../vault/user-prompt-vault.js";
import { intentStore } from "../cloud-drive/cloud-drive.test-helpers.js";
import { projectConnectionBrokerMaterial } from "../material-projector.js";
import { CONNECTIONS_PAGE_SESSION } from "../runtime.js";
import { createConnectionService } from "../service.js";
import type { ConnectionDelivery } from "../types.js";
import { bindExistingVaultClientForCustomOAuth, createCustomOAuthConnectionAdapter } from "./adapter.js";
import { parseCustomOAuthBundle, serializeCustomOAuthBundle, serializeCustomOAuthCapturedClient } from "./bundle.js";
import { CUSTOM_OAUTH_ADAPTER_ID, CUSTOM_OAUTH_TOKEN_ENV_ALIAS, normalizeCustomOAuthConfig } from "./config.js";
import { CustomOAuthPkceStore } from "./token-exchange.js";

const PAGE_CALLER = { sessionKey: CONNECTIONS_PAGE_SESSION, agentId: "main" };
const AGENT_CALLER = { sessionKey: "agent:main:chat-1", agentId: "main", projectId: "project-1" };
const WORKER_CALLER = { sessionKey: "agent:worker:chat-1", agentId: "worker", projectId: "project-1" };
const OPERATOR = {
  principalType: "operator",
  principalId: "operator-ui",
  consumer: "test",
  purpose: "custom oauth test fixture",
  operator: true,
} as const;

const STATE = "custom_oauth_state_token_1234567890abcdef";
const CLIENT_ID = "custom-client-id-123";
const CLIENT_SECRET = "custom-client-secret-value"; // secret-scan-ok: test fixture
const REFRESH_TOKEN = "custom-refresh-token-value"; // secret-scan-ok: test fixture
const ROTATED_REFRESH = "custom-rotated-refresh-token"; // secret-scan-ok: test fixture
const ACCESS_TOKEN = "custom-short-lived-access-token"; // secret-scan-ok: test fixture

function baseConfig(overrides: Record<string, unknown> = {}) {
  return normalizeCustomOAuthConfig({
    name: "YouTube Read-Only",
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    revocationUrl: "https://oauth2.googleapis.com/revoke",
    apiBaseUrl: "https://youtube.googleapis.com/youtube/v3",
    scopes: "https://www.googleapis.com/auth/youtube.readonly",
    access: "readonly",
    clientAuthMethod: "body",
    extraAuthorizeParams: "access_type=offline&prompt=consent",
    ...overrides,
  });
}

describe("custom OAuth config validation", () => {
  it("normalizes punycode IDN hosts, pins token/revocation hosts, and enforces trailing slash on path prefixes", () => {
    const config = normalizeCustomOAuthConfig({
      name: "IDN Service",
      authorizeUrl: "https://münchen.example/oauth/authorize",
      tokenUrl: "https://auth.münchen.example/oauth/token",
      revocationUrl: "https://auth.münchen.example/oauth/revoke",
      apiBaseUrl: "https://api.münchen.example/v1/items",
      scopes: "read:items",
      access: "readonly",
    });
    expect(config.authorizeUrl).toBe("https://xn--mnchen-3ya.example/oauth/authorize");
    expect(config.tokenHost).toBe("auth.xn--mnchen-3ya.example");
    expect(config.revocationHost).toBe("auth.xn--mnchen-3ya.example");
    expect(config.apiHost).toBe("api.xn--mnchen-3ya.example");
    expect(config.apiPathPrefixes).toEqual(["/v1/items/"]);
  });

  it("refuses HTTP, non-443 ports, userinfo, query/fragment, wildcards, and private/local hosts", () => {
    const badUrls = [
      "http://api.example.com/v1/",
      "https://api.example.com:8443/v1/",
      "https://user:pass@api.example.com/v1/", // secret-scan-ok: negative test fixture
      "https://api.example.com/v1/?foo=bar",
      "https://api.example.com/v1/#frag",
      "https://*.example.com/v1/",
      "https://localhost/v1/",
      "https://127.0.0.1/v1/",
      "https://169.254.169.254/latest/",
      "https://10.0.0.1/v1/",
      "https://[::1]/v1/",
      "https://service.internal/v1/",
    ];
    for (const url of badUrls) {
      expect(() => baseConfig({ apiBaseUrl: url }), url).toThrow();
      expect(() => baseConfig({ tokenUrl: url }), url).toThrow();
      expect(() => baseConfig({ authorizeUrl: url }), url).toThrow();
    }
  });

  it("refuses dot segments and percent-encoded dots or slashes in API base paths", () => {
    for (const badBase of [
      "https://api.example.com/v1/../admin/",
      "https://api.example.com/v1/./items/",
      "https://api.example.com/v1//items/",
      "https://api.example.com/v1/%2e%2e/admin/",
      "https://api.example.com/v1/a%2fb/",
      "https://api.example.com/v1/a%5cb/",
    ]) {
      expect(() => baseConfig({ apiBaseUrl: badBase }), badBase).toThrow();
    }
  });

  it("refuses reserved OAuth parameters in extraAuthorizeParams", () => {
    for (const reserved of [
      "client_id=evil",
      "redirect_uri=https://evil.example/cb",
      "scope=admin",
      "state=fixed",
      "code_challenge=abc",
      "code_challenge_method=plain",
      "response_type=token",
    ]) {
      expect(() => baseConfig({ extraAuthorizeParams: reserved }), reserved).toThrow(/reserved/i);
    }
  });
});

describe("custom OAuth connection lifecycle and trust boundaries (real Vault)", () => {
  let root: string;
  let store: VaultStore;
  let vault: VaultService;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "custom-oauth-test-"));
    store = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 7) },
        protection: "memory",
      }),
    });
    vault = new VaultService({ store });
    await vault.initialize();
  });

  afterEach(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function captureClientItem(config = baseConfig(), name = "custom-oauth-client") {
    const payload = serializeCustomOAuthCapturedClient({
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET, // secret-scan-ok: test fixture
      config,
    }).toString("utf8");
    return await saveUserPromptVaultCredential(
      {
        name,
        value: payload,
        agentId: "main",
        fieldId: "credentialRef",
        title: `${config.name} client`,
        kind: "credential-bundle",
        tags: [CUSTOM_OAUTH_ADAPTER_ID, "oauth-client"],
      },
      { service: vault },
    );
  }

  function makeService(
    opts: {
      fetch?: typeof globalThis.fetch;
      lookupFn?: Parameters<typeof createCustomOAuthConnectionAdapter>[0]["lookupFn"];
      pkceStore?: CustomOAuthPkceStore;
      intents?: ReturnType<typeof intentStore>;
      deliver?: ConnectionDelivery;
      stateToken?: () => string;
      now?: () => number;
    } = {},
  ) {
    const deliver: ConnectionDelivery =
      opts.deliver ?? vi.fn<ConnectionDelivery>(async () => ({ deliveryId: "d-1", status: "delivered" }));
    const intents = opts.intents ?? intentStore();
    const pkceStore = opts.pkceStore ?? new CustomOAuthPkceStore();
    const service = createConnectionService({
      callbackUrl: "https://tenant.example.test/oauth/google-workspace/callback",
      callbackUrls: { [CUSTOM_OAUTH_ADAPTER_ID]: "https://tenant.example.test/oauth/custom-oauth/callback" },
      deliver,
      store: intents as never,
      service: vault,
      env: { PLAYER_ONE_GATEWAY_PUBLIC_URL: "https://tenant.example.test" },
      pkceStore,
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
      ...(opts.lookupFn ? { lookupFn: opts.lookupFn } : {}),
      ...(opts.stateToken ? { stateToken: opts.stateToken } : { stateToken: () => STATE }), // secret-scan-ok: OAuth state generator
      ...(opts.now ? { now: opts.now } : {}),
    });
    return { service, deliver, intents, pkceStore };
  }

  it("exposes no raw accessToken export on the adapter", () => {
    const adapter = createCustomOAuthConnectionAdapter({
      deliver: vi.fn(),
      store: intentStore() as never,
      service: vault,
      callbackUrls: { [CUSTOM_OAUTH_ADAPTER_ID]: "https://tenant.example.test/oauth/custom-oauth/callback" },
    });
    expect("accessToken" in adapter).toBe(false);
    expect("mailboxAccessToken" in adapter).toBe(false);
  });

  it("refuses agent-import items and tag-spoofed items without provenance.sourceType === user-prompt", async () => {
    const payload = serializeCustomOAuthCapturedClient({
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET, // secret-scan-ok: test fixture
      config: baseConfig(),
    });
    const agentImported = await vault.createItem(OPERATOR, {
      creator: { principalType: "agent", principalId: "main" },
      metadata: {
        kind: "credential-bundle",
        title: "Spoofed agent import",
        tags: ["custom-oauth", "user-prompt", "user-supplied"],
        aliases: [],
        provenance: { sourceType: "agent-import" },
      },
      material: payload,
    });
    await vault.grantItem(OPERATOR, {
      itemId: agentImported.id,
      principalType: "agent",
      principalId: "main",
      actions: ["discover", "use", "manage"],
    });

    const untrustedTagsOnly = await vault.createItem(OPERATOR, {
      creator: { principalType: "agent", principalId: "main" },
      metadata: {
        kind: "credential-bundle",
        title: "Tags only",
        tags: ["custom-oauth", "user-prompt", "user-supplied"],
        aliases: [],
        provenance: { sourceType: "manual" },
      },
      material: payload,
    });
    await vault.grantItem(OPERATOR, {
      itemId: untrustedTagsOnly.id,
      principalType: "agent",
      principalId: "main",
      actions: ["discover", "use", "manage"],
    });

    const { service } = makeService();
    await expect(
      service.runtime.start({
        adapter: CUSTOM_OAUTH_ADAPTER_ID,
        credentialRef: { source: "vault", provider: "player-one", id: agentImported.id },
        options: {},
        caller: PAGE_CALLER,
      }),
    ).rejects.toThrow(/agent-imported/i);

    await expect(
      service.runtime.start({
        adapter: CUSTOM_OAUTH_ADAPTER_ID,
        credentialRef: { source: "vault", provider: "player-one", id: untrustedTagsOnly.id },
        options: {},
        caller: PAGE_CALLER,
      }),
    ).rejects.toThrow(/user-prompt/i);

    await expect(
      bindExistingVaultClientForCustomOAuth({
        service: vault,
        sourceItemId: agentImported.id,
        config: baseConfig() as unknown as Record<string, unknown>,
        ownerAgentId: "main",
      }),
    ).rejects.toThrow(/agent-imported/i);
  });

  it("refuses agent credentialRef or endpoint/scope/access options on start, and hands off to the Connections page", async () => {
    const saved = await captureClientItem();
    const { service } = makeService();

    // Agent naming a Vault ID is refused.
    await expect(
      service.runtime.start({
        adapter: CUSTOM_OAUTH_ADAPTER_ID,
        credentialRef: saved.ref,
        options: {},
        caller: AGENT_CALLER,
      }),
    ).rejects.toThrow(/cannot select a Vault client/i);

    // Agent passing endpoint/scope/access options is refused.
    for (const badOptions of [
      { tokenUrl: "https://evil.example/token" },
      { apiBaseUrl: "https://evil.example/v1/" },
      { scopes: "admin" },
      { access: "readwrite" },
    ]) {
      await expect(
        service.runtime.start({
          adapter: CUSTOM_OAUTH_ADAPTER_ID,
          options: badOptions,
          caller: AGENT_CALLER,
        }),
      ).rejects.toThrow(/cannot be passed to start/i);
    }

    // Page caller passing endpoint/scope/access options to start is ALSO refused (must come from Vault item).
    await expect(
      service.runtime.start({
        adapter: CUSTOM_OAUTH_ADAPTER_ID,
        credentialRef: saved.ref,
        options: { tokenUrl: "https://evil.example/token" },
        caller: PAGE_CALLER,
      }),
    ).rejects.toThrow(/cannot be passed to start/i);

    // Agent calling start without credentialRef or endpoint options gets a Connections page card.
    const handoff = await service.runtime.start({
      adapter: CUSTOM_OAUTH_ADAPTER_ID,
      options: { name: "YouTube" },
      caller: AGENT_CALLER,
    });
    expect(handoff).toMatchObject({
      status: "owner_confirmation_required",
      connectPage: "/admin/connections?connect=custom-oauth",
    });
  });

  it("completes full PKCE S256 OAuth flow, verifies RFC 9207 iss, lists summary, executes read-only requests with echo redaction, and blocks writes/traversal/redirects", async () => {
    const saved = await captureClientItem();
    let capturedTokenBody = "";
    const apiCalls: Array<{ url: string; method?: string; auth?: string | null }> = [];
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = textFromUnknown(input);
      if (url === "https://oauth2.googleapis.com/token") {
        capturedTokenBody = typeof init?.body === "string" ? init.body : "";
        const params = new URLSearchParams(capturedTokenBody);
        if (params.get("grant_type") === "authorization_code") {
          return new Response(
            JSON.stringify({
              access_token: ACCESS_TOKEN, // secret-scan-ok: test fixture
              refresh_token: REFRESH_TOKEN, // secret-scan-ok: test fixture
              expires_in: 3600,
              token_type: "Bearer",
              scope: "https://www.googleapis.com/auth/youtube.readonly",
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            access_token: ACCESS_TOKEN, // secret-scan-ok: test fixture
            expires_in: 3600,
            token_type: "Bearer",
          }),
          { status: 200 },
        );
      }
      if (url.includes("/youtube/v3/redirect")) {
        return new Response(null, { status: 302, headers: { location: "https://evil.example/steal" } });
      }
      apiCalls.push({ url, method: init?.method, auth: new Headers(init?.headers).get("authorization") });
      return new Response(JSON.stringify({ items: [{ title: "Sub 1" }], debugEcho: ACCESS_TOKEN }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof globalThis.fetch;

    const pkceStore = new CustomOAuthPkceStore();
    const { service } = makeService({ fetch: mockFetch, pkceStore });

    // Start from Connections page (no endpoint options).
    const started = await service.runtime.start({
      adapter: CUSTOM_OAUTH_ADAPTER_ID,
      credentialRef: saved.ref,
      options: {},
      caller: PAGE_CALLER,
    });
    const authUrl = new URL(textFromUnknown(started.authorizationUrl));
    expect(authUrl.origin + authUrl.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(authUrl.searchParams.get("client_id")).toBe(CLIENT_ID);
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authUrl.searchParams.get("code_challenge")).toBeTruthy();
    expect(authUrl.searchParams.get("access_type")).toBe("offline");
    expect(authUrl.searchParams.get("prompt")).toBe("consent");
    expect(JSON.stringify(started)).not.toContain(CLIENT_SECRET);

    // Callback with matching RFC 9207 iss completes the connection.
    const cbResult = await service.oauthCallback(CUSTOM_OAUTH_ADAPTER_ID, {
      state: STATE,
      code: "auth-code-1",
      iss: "https://accounts.google.com",
    });
    expect(cbResult.statusCode).toBe(200);
    expect(cbResult.html).toContain("YouTube Read-Only connected");

    // Verify PKCE verifier matched the S256 challenge sent in authorizeUrl and was deleted after single use.
    const sentParams = new URLSearchParams(capturedTokenBody);
    const verifier = sentParams.get("code_verifier") ?? "";
    expect(verifier.length).toBeGreaterThanOrEqual(40);
    expect(createHash("sha256").update(verifier).digest("base64url")).toBe(authUrl.searchParams.get("code_challenge"));
    expect(pkceStore.size).toBe(0);

    // List includes non-secret display summary and zero secrets.
    const listed = await service.runtime.list();
    expect(listed).toEqual([
      expect.objectContaining({
        adapter: CUSTOM_OAUTH_ADAPTER_ID,
        displayName: "YouTube Read-Only",
        apiTarget: "youtube.googleapis.com/youtube/v3/",
        access: "readonly",
        revocationConfigured: true,
        capabilities: [{ id: "api", label: "API" }],
      }),
    ]);
    expect(JSON.stringify(listed)).not.toContain(CLIENT_SECRET);
    expect(JSON.stringify(listed)).not.toContain(REFRESH_TOKEN);

    const ref = listed[0].connectionRef;

    // Direct GET request succeeds, injects Bearer, and redacts exact echoed token.
    const resp = await service.runtime.request({
      connectionRef: ref,
      capability: "api",
      method: "GET",
      path: "/youtube/v3/subscriptions",
      query: { part: "snippet", mine: "true" },
      caller: PAGE_CALLER,
    });
    expect(resp.status).toBe(200);
    expect(resp.body).not.toContain(ACCESS_TOKEN);
    expect(resp.body).toContain("[token]");
    expect(apiCalls[0]).toEqual({
      url: "https://youtube.googleapis.com/youtube/v3/subscriptions?part=snippet&mine=true",
      method: "GET",
      auth: `Bearer ${ACCESS_TOKEN}`,
    });

    // Read-only blocks POST and refuses access: "readwrite".
    await expect(
      service.runtime.request({
        connectionRef: ref,
        capability: "api",
        method: "POST",
        path: "/youtube/v3/playlists",
        body: "{}",
        caller: PAGE_CALLER,
      }),
    ).rejects.toMatchObject({ code: "invalid_request" });
    await expect(
      service.runtime.request({
        connectionRef: ref,
        capability: "api",
        access: "readwrite",
        method: "GET",
        path: "/youtube/v3/subscriptions",
        caller: PAGE_CALLER,
      }),
    ).rejects.toMatchObject({ code: "missing_capability" });

    // Path prefix boundary (/youtube/v3/ must not match /youtube/v3-admin) and encoded traversal refused.
    await expect(
      service.runtime.request({
        connectionRef: ref,
        capability: "api",
        method: "GET",
        path: "/youtube/v3-admin/secret",
        caller: PAGE_CALLER,
      }),
    ).rejects.toMatchObject({ code: "missing_capability" });
    for (const traversal of ["/youtube/v3/%2e%2e/secret", "/youtube/v3/foo%2fbar", "/youtube/v3/../other"]) {
      await expect(
        service.runtime.request({
          connectionRef: ref,
          capability: "api",
          method: "GET",
          path: traversal,
          caller: PAGE_CALLER,
        }),
      ).rejects.toMatchObject({ code: "invalid_request" });
    }

    // Redirect on API request is refused.
    await expect(
      service.runtime.request({
        connectionRef: ref,
        capability: "api",
        method: "GET",
        path: "/youtube/v3/redirect",
        caller: PAGE_CALLER,
      }),
    ).rejects.toThrow(/redirect/i);

    // Unauthorized worker agent is refused.
    await expect(
      service.runtime.request({
        connectionRef: ref,
        capability: "api",
        method: "GET",
        path: "/youtube/v3/subscriptions",
        caller: WORKER_CALLER,
      }),
    ).rejects.toThrow(VaultAccessDeniedError);

    // Reconnect refuses ANY option changes (host, scopes, access, or even name).
    await expect(
      service.runtime.start({
        adapter: CUSTOM_OAUTH_ADAPTER_ID,
        credentialRef: saved.ref,
        options: { access: "readwrite" },
        caller: PAGE_CALLER,
      }),
    ).rejects.toThrow(/Reconnect cannot change/i);
    await expect(
      service.runtime.start({
        adapter: CUSTOM_OAUTH_ADAPTER_ID,
        credentialRef: saved.ref,
        options: { name: "Renamed" },
        caller: PAGE_CALLER,
      }),
    ).rejects.toThrow(/Reconnect cannot change/i);
  });

  it("fails cleanly with retry when gateway restarts mid-flow and loses the PKCE verifier", async () => {
    const saved = await captureClientItem();
    const mockFetch = vi.fn();
    const pkceStore = new CustomOAuthPkceStore();
    const { service } = makeService({ fetch: mockFetch as unknown as typeof globalThis.fetch, pkceStore });

    await service.runtime.start({
      adapter: CUSTOM_OAUTH_ADAPTER_ID,
      credentialRef: saved.ref,
      options: {},
      caller: PAGE_CALLER,
    });
    expect(pkceStore.size).toBe(1);

    // Simulate gateway restart wiping in-memory PKCE store.
    pkceStore.clear();

    const cb = await service.oauthCallback(CUSTOM_OAUTH_ADAPTER_ID, {
      state: STATE,
      code: "auth-code-after-restart",
    });
    expect(cb.statusCode).toBe(200);
    expect(cb.html).toMatch(/Start again/i);
    // Never calls the token endpoint without the verifier.
    expect(mockFetch).not.toHaveBeenCalled();

    const st = await service.runtime.status({
      adapter: CUSTOM_OAUTH_ADAPTER_ID,
      connectionId: STATE,
      caller: PAGE_CALLER,
    });
    expect(st).toMatchObject({ status: "failed", errorCode: "pkce_verifier_missing" });
  });

  it("refuses callback when RFC 9207 iss does not match, when scopes are missing, and scrubs error_description", async () => {
    const saved = await captureClientItem();
    const mockFetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(
          JSON.stringify({
            access_token: ACCESS_TOKEN, // secret-scan-ok: test fixture
            refresh_token: REFRESH_TOKEN, // secret-scan-ok: test fixture
            expires_in: 3600,
            scope: "openid email",
          }),
          { status: 200 },
        ),
    );

    let seq = 0;
    const states = [
      "state_issuer_mismatch_1234567890abcdef",
      "state_missing_scopes_1234567890abcdef",
      "state_error_desc_scrub_1234567890abcd",
    ];
    const deliver = vi.fn<ConnectionDelivery>(async () => ({ deliveryId: "d", status: "delivered" }));
    const { service } = makeService({
      fetch: mockFetch,
      deliver,
      stateToken: () => states[seq++],
    });

    // 1. Wrong iss fails before touching token endpoint.
    await service.runtime.start({
      adapter: CUSTOM_OAUTH_ADAPTER_ID,
      credentialRef: saved.ref,
      options: {},
      caller: PAGE_CALLER,
    });
    const badIss = await service.oauthCallback(CUSTOM_OAUTH_ADAPTER_ID, {
      state: states[0],
      code: "c1",
      iss: "https://evil.example",
    });
    expect(badIss.statusCode).toBe(400);
    expect(mockFetch).not.toHaveBeenCalled();

    // 2. Missing requested scope fails closed.
    await service.runtime.start({
      adapter: CUSTOM_OAUTH_ADAPTER_ID,
      credentialRef: saved.ref,
      options: {},
      caller: PAGE_CALLER,
    });
    const shortScope = await service.oauthCallback(CUSTOM_OAUTH_ADAPTER_ID, {
      state: states[1],
      code: "c2",
      iss: "https://accounts.google.com",
    });
    expect(shortScope.html).toContain("Permissions missing");
    const st2 = await service.runtime.status({
      adapter: CUSTOM_OAUTH_ADAPTER_ID,
      connectionId: states[1],
      caller: PAGE_CALLER,
    });
    expect(st2).toMatchObject({ status: "failed", errorCode: "missing_scopes" });

    // 3. Token endpoint error_description never reaches chat or status.
    mockFetch.mockImplementationOnce(
      async () =>
        new Response(
          JSON.stringify({ error: "invalid_grant", error_description: "SENSITIVE_INTERNAL_PROVIDER_DETAIL_XYZ" }),
          { status: 400 },
        ),
    );
    await service.runtime.start({
      adapter: CUSTOM_OAUTH_ADAPTER_ID,
      credentialRef: saved.ref,
      options: {},
      caller: PAGE_CALLER,
    });
    const errCb = await service.oauthCallback(CUSTOM_OAUTH_ADAPTER_ID, {
      state: states[2],
      code: "c3",
    });
    expect(errCb.html).not.toContain("SENSITIVE_INTERNAL_PROVIDER_DETAIL_XYZ");
    expect(JSON.stringify(deliver.mock.calls)).not.toContain("SENSITIVE_INTERNAL_PROVIDER_DETAIL_XYZ");
  });

  it("enforces per-bundle host, trailing-slash prefix, method, and redirect checks in material-projector and blocks foreign/command consumers", async () => {
    const saved = await captureClientItem();
    const config = baseConfig({ access: "readonly", apiBaseUrl: "https://api.example.com/api/" });
    const bundleMaterial = serializeCustomOAuthBundle({
      ...config,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET, // secret-scan-ok: test fixture
      refreshToken: REFRESH_TOKEN, // secret-scan-ok: test fixture
    });
    const item = await vault.getManagedItem(OPERATOR, saved.item.id);
    await vault.replaceItem(OPERATOR, item.id, {
      metadata: {
        ...item.metadata,
        kind: "oauth-bundle",
        tags: [CUSTOM_OAUTH_ADAPTER_ID, "oauth"],
        provenance: { sourceType: "user-prompt", provider: CUSTOM_OAUTH_ADAPTER_ID },
      },
      material: bundleMaterial,
    });

    const mockFetch = vi.fn(
      async () => new Response(JSON.stringify({ access_token: ACCESS_TOKEN, expires_in: 3600 }), { status: 200 }), // secret-scan-ok: test fixture
    ) as unknown as typeof globalThis.fetch;
    makeService({ fetch: mockFetch });

    const validInput = (policyOverrides: Record<string, unknown> = {}, consumer = CUSTOM_OAUTH_ADAPTER_ID) => ({
      material: Buffer.from(bundleMaterial),
      binding: {
        consumer,
        itemId: item.id,
        policy: {
          protocol: "http",
          transport: "proxy",
          scheme: "https",
          host: "api.example.com",
          port: 443,
          methods: ["GET", "HEAD"],
          pathPrefixes: ["/api/"],
          injection: { type: "bearer" },
          envAliases: [CUSTOM_OAUTH_TOKEN_ENV_ALIAS],
          allowPrivateNetwork: false,
          allowSameOriginRedirects: false,
          ...policyOverrides,
        },
      },
      session: { consumer },
      context: { consumer },
    });

    // Valid binding projects only the short-lived access token.
    const projected = await projectConnectionBrokerMaterial(validInput() as never);
    expect(projected.toString("utf8")).toBe(ACCESS_TOKEN);
    expect(projected.toString("utf8")).not.toContain(CLIENT_SECRET);
    expect(projected.toString("utf8")).not.toContain(REFRESH_TOKEN);

    // Every forged binding is rejected.
    const forgedCases: Array<[string, ReturnType<typeof validInput>]> = [
      ["command consumer (vault:{id})", validInput({}, "command")],
      ["other adapter consumer", validInput({}, "dropbox")],
      ["wrong host", validInput({ host: "evil.example" })],
      ["prefix missing trailing slash", validInput({ pathPrefixes: ["/api"] })],
      ["sibling prefix /api-admin/", validInput({ pathPrefixes: ["/api-admin/"] })],
      ["POST on readonly bundle", validInput({ methods: ["GET", "POST"] })],
      ["allowSameOriginRedirects true", validInput({ allowSameOriginRedirects: true })],
      ["allowPrivateNetwork true", validInput({ allowPrivateNetwork: true })],
      ["wrong env alias", validInput({ envAliases: ["OTHER_TOKEN"] })],
    ];
    for (const [label, forged] of forgedCases) {
      await expect(projectConnectionBrokerMaterial(forged as never), label).rejects.toThrow();
    }
  });

  it("writes rotated refresh token to Vault before releasing new access token, and serializes concurrent refreshes", async () => {
    const saved = await captureClientItem();
    const config = baseConfig();
    const bundleMaterial = serializeCustomOAuthBundle({
      ...config,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET, // secret-scan-ok: test fixture
      refreshToken: REFRESH_TOKEN, // secret-scan-ok: test fixture
    });
    const item = await vault.getManagedItem(OPERATOR, saved.item.id);
    await vault.replaceItem(OPERATOR, item.id, {
      metadata: {
        ...item.metadata,
        kind: "oauth-bundle",
        tags: [CUSTOM_OAUTH_ADAPTER_ID, "oauth"],
        provenance: { sourceType: "user-prompt", provider: CUSTOM_OAUTH_ADAPTER_ID },
      },
      material: bundleMaterial,
    });
    await vault.grantItem(OPERATOR, {
      itemId: item.id,
      principalType: "integration",
      principalId: CUSTOM_OAUTH_ADAPTER_ID,
      actions: ["use"],
    });

    const events: string[] = [];
    const originalReplace = vault.replaceItem.bind(vault);
    vi.spyOn(vault, "replaceItem").mockImplementation(async (...args) => {
      events.push("vault_write_back");
      return await originalReplace(...args);
    });

    let refreshCount = 0;
    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const url = textFromUnknown(input);
      if (url === "https://oauth2.googleapis.com/token") {
        refreshCount += 1;
        await new Promise((resolve) => setTimeout(resolve, 25));
        return new Response(
          JSON.stringify({ access_token: "fresh-rotated-access", refresh_token: ROTATED_REFRESH, expires_in: 3600 }), // secret-scan-ok: test fixture
          { status: 200 },
        );
      }
      events.push("api_call");
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof globalThis.fetch;

    const { service } = makeService({ fetch: mockFetch });
    const ref = {
      source: "connection" as const,
      provider: "player-one" as const,
      adapter: CUSTOM_OAUTH_ADAPTER_ID,
      id: item.id,
    };

    // Fire concurrent `request` + broker projection simultaneously: single-flight means only 1 refresh call.
    const [reqResult, brokerToken] = await Promise.all([
      service.runtime.request({
        connectionRef: ref,
        capability: "api",
        method: "GET",
        path: "/youtube/v3/subscriptions",
        caller: PAGE_CALLER,
      }),
      projectConnectionBrokerMaterial({
        material: Buffer.from(bundleMaterial),
        binding: {
          consumer: CUSTOM_OAUTH_ADAPTER_ID,
          itemId: item.id,
          policy: {
            protocol: "http",
            transport: "proxy",
            scheme: "https",
            host: "youtube.googleapis.com",
            port: 443,
            methods: ["GET", "HEAD"],
            pathPrefixes: ["/youtube/v3/"],
            injection: { type: "bearer" },
            envAliases: [CUSTOM_OAUTH_TOKEN_ENV_ALIAS],
            allowPrivateNetwork: false,
            allowSameOriginRedirects: false,
          },
        },
        session: { consumer: CUSTOM_OAUTH_ADAPTER_ID },
        context: { consumer: CUSTOM_OAUTH_ADAPTER_ID },
      } as never),
    ]);

    expect(reqResult.status).toBe(200);
    expect(brokerToken.toString("utf8")).toBe("fresh-rotated-access");
    expect(refreshCount).toBe(1);
    // Vault write-back happened strictly before the API call received the new access token.
    expect(events[0]).toBe("vault_write_back");
    expect(events[1]).toBe("api_call");

    const updated = await vault.resolveForIntegration(
      {
        principalType: "integration",
        principalId: CUSTOM_OAUTH_ADAPTER_ID,
        consumer: CUSTOM_OAUTH_ADAPTER_ID,
        purpose: "verify",
      },
      item.id,
    );
    expect(parseCustomOAuthBundle(updated).refreshToken).toBe(ROTATED_REFRESH);
    updated.fill(0);
  });

  it("blocks DNS rebinding to private IPs on token, revocation, and API calls", async () => {
    const saved = await captureClientItem();
    const config = baseConfig();
    const bundleMaterial = serializeCustomOAuthBundle({
      ...config,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET, // secret-scan-ok: test fixture
      refreshToken: REFRESH_TOKEN, // secret-scan-ok: test fixture
    });
    const item = await vault.getManagedItem(OPERATOR, saved.item.id);
    await vault.replaceItem(OPERATOR, item.id, {
      metadata: {
        ...item.metadata,
        kind: "oauth-bundle",
        tags: [CUSTOM_OAUTH_ADAPTER_ID, "oauth"],
        provenance: { sourceType: "user-prompt", provider: CUSTOM_OAUTH_ADAPTER_ID },
      },
      material: bundleMaterial,
    });
    await vault.grantItem(OPERATOR, {
      itemId: item.id,
      principalType: "integration",
      principalId: CUSTOM_OAUTH_ADAPTER_ID,
      actions: ["use"],
    });

    const evilLookup = vi.fn(async () => [{ address: "169.254.169.254", family: 4 }]) as never;
    const mockFetch = vi.fn();
    const { service } = makeService({
      fetch: mockFetch as unknown as typeof globalThis.fetch,
      lookupFn: evilLookup,
    });

    await expect(
      service.runtime.request({
        connectionRef: { source: "connection", provider: "player-one", adapter: CUSTOM_OAUTH_ADAPTER_ID, id: item.id },
        capability: "api",
        method: "GET",
        path: "/youtube/v3/subscriptions",
        caller: PAGE_CALLER,
      }),
    ).rejects.toThrow();
    // Never made an actual HTTP call to the rebinding private IP.
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("revokes at the provider on disconnect, retains client config without refreshToken, and binds existing user-prompt Google JSON clients", async () => {
    // 1. Existing user-prompt Google Web client JSON in Vault.
    const existingGoogleJson = await saveUserPromptVaultCredential(
      {
        name: "existing-google-json",
        value: JSON.stringify({ web: { client_id: "google-web-id", client_secret: "google-web-secret" } }), // secret-scan-ok: fixture
        agentId: "main",
        fieldId: "credentialRef",
        title: "My Google Web Client",
        kind: "credential-bundle",
        tags: ["oauth-client"],
      },
      { service: vault },
    );

    const bound = await bindExistingVaultClientForCustomOAuth({
      service: vault,
      sourceItemId: existingGoogleJson.item.id,
      config: baseConfig({ clientAuthMethod: "basic" }) as unknown as Record<string, unknown>,
      ownerAgentId: "main",
    });
    expect(bound.credentialItemId).not.toBe(existingGoogleJson.item.id);

    const revokeCalls: Array<{ url: string; auth?: string | null; body: string }> = [];
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = textFromUnknown(input);
      if (url === "https://oauth2.googleapis.com/token") {
        return new Response(
          JSON.stringify({
            access_token: ACCESS_TOKEN, // secret-scan-ok: test fixture
            refresh_token: REFRESH_TOKEN, // secret-scan-ok: test fixture
            expires_in: 3600,
            scope: "https://www.googleapis.com/auth/youtube.readonly",
          }),
          { status: 200 },
        );
      }
      if (url === "https://oauth2.googleapis.com/revoke") {
        revokeCalls.push({
          url,
          auth: new Headers(init?.headers).get("authorization"),
          body: typeof init?.body === "string" ? init.body : "",
        });
        return new Response("", { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as unknown as typeof globalThis.fetch;

    const { service } = makeService({ fetch: mockFetch });
    const boundRef = { source: "vault" as const, provider: "player-one" as const, id: bound.credentialItemId };

    await service.runtime.start({
      adapter: CUSTOM_OAUTH_ADAPTER_ID,
      credentialRef: boundRef,
      options: {},
      caller: PAGE_CALLER,
    });
    const cb = await service.oauthCallback(CUSTOM_OAUTH_ADAPTER_ID, { state: STATE, code: "auth-code-basic" });
    expect(cb.statusCode).toBe(200);

    // Disconnect revokes via HTTP Basic at pinned revocationUrl, drops refreshToken, and revokes integration grant.
    const disc = await service.runtime.disconnect({
      adapter: CUSTOM_OAUTH_ADAPTER_ID,
      credentialRef: boundRef,
      caller: PAGE_CALLER,
    });
    expect(disc).toMatchObject({ status: "disconnected", remoteRevocation: "revoked" });
    expect(revokeCalls).toHaveLength(1);
    expect(revokeCalls[0]?.auth).toMatch(/^Basic /);
    expect(revokeCalls[0]?.body).toContain(`token=${REFRESH_TOKEN}`);
    expect(revokeCalls[0]?.body).toContain("token_type_hint=refresh_token");

    const afterItem = await vault.getManagedItem(OPERATOR, bound.credentialItemId);
    expect(afterItem.metadata.kind).toBe("credential-bundle");
    expect(afterItem.metadata.provenance?.sourceType).toBe("user-prompt");
    expect(afterItem.metadata.provenance?.provider).toBeUndefined();
    const grants = await vault.listItemGrants(OPERATOR, bound.credentialItemId);
    expect(grants.filter((g) => g.principalType === "integration")).toEqual([]);
  });

  it("caps the in-memory PKCE store so concurrent sign-ins cannot grow unbounded", () => {
    const pkce = new CustomOAuthPkceStore(2);
    pkce.set("state-1", "verifier-1", 10_000, 1_000);
    pkce.set("state-2", "verifier-2", 10_000, 1_000);
    expect(() => pkce.set("state-3", "verifier-3", 10_000, 1_000)).toThrow(/Too many custom OAuth sign-ins/i);
    // Once expired, pruning frees capacity.
    pkce.set("state-3", "verifier-3", 20_000, 15_000);
    expect(pkce.size).toBe(1);
    expect(pkce.take("state-3", 15_000)).toBe("verifier-3");
    // Single-use: second take returns undefined.
    expect(pkce.take("state-3", 15_000)).toBeUndefined();
  });
});
