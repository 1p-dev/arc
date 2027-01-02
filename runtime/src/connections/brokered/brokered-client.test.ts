import { createHash } from "node:crypto";
import * as fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createConnectionsTool } from "../../agents/tools/connections-tool.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { startMaintenanceScheduler } from "../../gateway/maintenance-scheduler.js";
import { PENDING_CONNECTIONS_SWEEP_INTERVAL_MS, pendingConnectionsSweepJob } from "../../gateway/server-maintenance.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { createPluginRegistry, type PluginRecord } from "../../plugins/registry.js";
import { getActivePluginRegistry, setActivePluginRegistry } from "../../plugins/runtime.js";
import type { PluginRuntime } from "../../plugins/runtime/types.js";
import type { ConnectionClientCapability, ConnectionClientRegistration } from "../../plugins/types.js";
import { StaticVaultKeyProvider } from "../../vault/key-provider.js";
import { VaultService } from "../../vault/service.js";
import { VaultStore } from "../../vault/store.js";
import type { VaultAuthorizationContext, VaultUseBinding, VaultUseSession } from "../../vault/types.js";
import { saveUserPromptVaultCredential } from "../../vault/user-prompt-vault.js";
import { serializeGoogleWorkspaceOAuthBundle } from "../google-workspace-oauth.js";
import { createConnectionOAuthHttpHandler } from "../http.js";
import { projectConnectionBrokerMaterial } from "../material-projector.js";
import { CONNECTIONS_PAGE_SESSION } from "../runtime.js";
import { createConnectionService, type ConnectionService } from "../service.js";
import { ConnectionOAuthIntentStore } from "../store.js";
import { parseBrokeredConnectionBundle } from "./bundle.js";
import { PENDING_CONFIRM_TTL_MS } from "./flow.js";

const SECRET_BLOB_INITIAL = "v1.meta-init.iv-init.SECRET_OPAQUE_BLOB_1";
const SECRET_BLOB_ROTATED = "v1.meta-rot.iv-rot.SECRET_OPAQUE_BLOB_2";
const SECRET_ACCESS_INITIAL = "SECRET_ACCESS_TOKEN_INITIAL_999"; // secret-scan-ok: test fixture
const SECRET_ACCESS_REFRESHED = "SECRET_ACCESS_TOKEN_REFRESHED_888"; // secret-scan-ok: test fixture
const SECRET_HANDLE = "SECRET_PICKUP_HANDLE_1234567890abcdef"; // secret-scan-ok: test fixture
const OWNER_SESSION_TOKEN = "owner-session-token-this-install"; // secret-scan-ok: test fixture
const OTHER_INSTALL_TOKEN = "other-install-session-token"; // secret-scan-ok: test fixture
const TEST_EMAIL = "person@example.test"; // pii-ok: test fixture

function makeOperatorRecord(): PluginRecord {
  return {
    id: "hosted-extension",
    name: "Hosted Extension",
    source: "/etc/1p/extensions/hosted-extension/index.mjs",
    rootDir: "/etc/1p/extensions/hosted-extension",
    origin: "config",
    operatorExtension: true,
    declaredConnectionClients: ["managed-oauth"],
    enabled: true,
    status: "loaded",
    toolNames: [],
    hookNames: [],
    channelIds: [],
    providerIds: [],
    speechProviderIds: [],
    mediaUnderstandingProviderIds: [],
    imageGenerationProviderIds: [],
    webSearchProviderIds: [],
    gatewayMethods: [],
    cliCommands: [],
    services: [],
    commands: [],
    httpRoutes: 0,
    hookCount: 0,
    configSchema: true,
  };
}

function registerClientInPluginRegistry(client?: ConnectionClientRegistration) {
  const { registry, createApi } = createPluginRegistry({
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    runtime: {} as PluginRuntime,
    suppressGlobalCommands: true,
  });
  if (client) {
    const api = createApi(makeOperatorRecord(), { config: {} as PlayerOneConfig });
    api.registerConnectionClient(client);
    expect(registry.diagnostics).toEqual([]);
  }
  setActivePluginRegistry(registry);
  return registry;
}

async function invokeHttp(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<boolean>,
  url: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  } = {},
): Promise<{ handled: boolean; statusCode: number; headers: Record<string, string>; body: string }> {
  const resHeaders: Record<string, string> = {};
  let body = "";
  const res = {
    statusCode: 200,
    setHeader(name: string, value: string) {
      resHeaders[name.toLowerCase()] = String(value);
    },
    end(chunk?: string) {
      if (chunk) {
        body += chunk;
      }
    },
  } as unknown as ServerResponse;
  const reqHeaders: Record<string, string> = {
    host: "tenant.example.test",
  };
  for (const [k, v] of Object.entries(options.headers ?? {})) {
    reqHeaders[k.toLowerCase()] = v;
  }
  const stream = Readable.from(options.body ? [Buffer.from(options.body, "utf8")] : []);
  const req = Object.assign(stream, {
    url,
    method: options.method ?? "GET",
    headers: reqHeaders,
  }) as unknown as IncomingMessage;
  const handled = await handler(req, res);
  return { handled, statusCode: res.statusCode, headers: resHeaders, body };
}

function extractCookiePair(setCookie: string | undefined): string {
  expect(setCookie).toBeTruthy();
  return String(setCookie).split(";")[0] ?? "";
}

function assertNoSecretsLeaked(haystack: unknown, extras: string[] = []): void {
  const text = typeof haystack === "string" ? haystack : JSON.stringify(haystack);
  for (const secret of [
    SECRET_BLOB_INITIAL,
    SECRET_BLOB_ROTATED,
    SECRET_ACCESS_INITIAL,
    SECRET_ACCESS_REFRESHED,
    SECRET_HANDLE,
    ...extras,
  ]) {
    if (secret) {
      expect(text).not.toContain(secret);
    }
  }
}

describe("brokered connection client seam (end-to-end with real Vault + SQLite + plugin registry)", () => {
  let root: string;
  let vaultStore: VaultStore;
  let vault: VaultService;
  let prevRegistry: ReturnType<typeof getActivePluginRegistry>;
  let logs: string[];
  let deliveries: Array<Record<string, unknown>>;

  beforeEach(async () => {
    prevRegistry = getActivePluginRegistry();
    root = fs.mkdtempSync(path.join(os.tmpdir(), "brokered-connections-"));
    setPlayerOneDbPathForTests(path.join(root, "player-one.db"));
    vaultStore = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 7) },
        protection: "memory",
      }),
    });
    vault = new VaultService({ store: vaultStore });
    await vault.initialize();
    logs = [];
    deliveries = [];
  });

  afterEach(() => {
    setActivePluginRegistry(prevRegistry!);
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    vaultStore.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function makeService(overrides: { now?: () => number; fetch?: typeof globalThis.fetch } = {}): {
    service: ConnectionService;
    store: ConnectionOAuthIntentStore;
    handler: (req: IncomingMessage, res: ServerResponse) => Promise<boolean>;
  } {
    const store = new ConnectionOAuthIntentStore();
    const service = createConnectionService({
      store,
      service: vault,
      deliver: async (params) => {
        deliveries.push(params as unknown as Record<string, unknown>);
        return { deliveryId: "del-1", status: "queued" as const };
      },
      env: { PLAYER_ONE_GATEWAY_PUBLIC_URL: "https://tenant.example.test" },
      logger: { warn: (msg) => logs.push(msg) },
      now: overrides.now,
      fetch: overrides.fetch,
    });
    const handler = createConnectionOAuthHttpHandler({
      service,
      authorizeOperatorSession: async (req) => req.headers.authorization === `Bearer ${OWNER_SESSION_TOKEN}`,
      logger: { warn: (msg) => logs.push(msg) },
    });
    return { service, store, handler };
  }

  function makeFakeClient(overrides: Partial<ConnectionClientRegistration> = {}): ConnectionClientRegistration {
    return {
      id: "managed-oauth",
      adapters: ["google-workspace", "microsoft-365", "onedrive", "dropbox"],
      capabilities: {
        "google-workspace": ["email.send", "calendar", "drive.picked"],
        "microsoft-365": ["email.send"],
        onedrive: ["storage"],
        dropbox: ["storage"],
      },
      mayOffer: () => ({ offer: true }),
      start: vi.fn(async ({ intentId }) => ({
        authorizationUrl: `https://connect.example.test/go/${intentId.slice(0, 8)}`,
        expiresAt: Date.now() + 120_000,
      })),
      collect: vi.fn(async ({ adapter }) => ({
        connection: SECRET_BLOB_INITIAL,
        accessToken: SECRET_ACCESS_INITIAL,
        expiresAt: Date.now() + 3_600_000,
        scopes:
          adapter === "google-workspace"
            ? [
                "openid",
                "email",
                "https://www.googleapis.com/auth/gmail.send",
                "https://www.googleapis.com/auth/calendar.events",
                "https://www.googleapis.com/auth/drive.file",
              ]
            : adapter === "microsoft-365"
              ? ["openid", "email", "offline_access", "Mail.Send"]
              : ["files.content.read", "files.content.write"],
        capabilities: (adapter === "google-workspace"
          ? ["email.send", "calendar", "drive.picked"]
          : adapter === "microsoft-365"
            ? ["email.send"]
            : ["storage"]) as ConnectionClientCapability[],
        account: { email: TEST_EMAIL, id: "acct-42" },
      })),
      accessToken: vi.fn(async () => ({
        accessToken: SECRET_ACCESS_REFRESHED,
        expiresAt: Date.now() + 3_600_000,
        connection: SECRET_BLOB_ROTATED,
      })),
      revoke: vi.fn(async () => {}),
      ...overrides,
    };
  }

  async function completeViaConfirmPage(
    handler: (req: IncomingMessage, res: ServerResponse) => Promise<boolean>,
    intentId: string,
    handle = SECRET_HANDLE,
  ): Promise<{ cfinCookie: string; finishUrl: string; confirmBody: Record<string, unknown> }> {
    const cb = await invokeHttp(
      handler,
      `/oauth/brokered/callback?intent=${encodeURIComponent(intentId)}&handle=${encodeURIComponent(handle)}`,
    );
    expect(cb.handled).toBe(true);
    expect(cb.statusCode).toBe(303);
    expect(cb.headers.location).toBe(`/connections/finish?intent=${encodeURIComponent(intentId)}`);
    expect(cb.headers.location).not.toContain("handle=");
    expect(cb.headers.location).not.toContain(handle);
    expect(cb.headers["cache-control"]).toBe("no-store");
    expect(cb.headers["referrer-policy"]).toBe("no-referrer");
    expect(cb.headers["set-cookie"]).toMatch(
      /^__Host-cfin=[A-Za-z0-9_-]+; HttpOnly; Secure; SameSite=Lax; Path=\/; Max-Age=600$/,
    );
    const cfinCookie = extractCookiePair(cb.headers["set-cookie"]);

    const inspectRes = await invokeHttp(handler, `/oauth/brokered/finish?intent=${encodeURIComponent(intentId)}`, {
      headers: {
        accept: "application/json",
        cookie: cfinCookie,
        authorization: `Bearer ${OWNER_SESSION_TOKEN}`,
      },
    });
    expect(inspectRes.statusCode).toBe(200);
    const inspected = JSON.parse(inspectRes.body) as { kind: string; csrfToken: string; intentId: string };
    expect(inspected.kind).toBe("confirm");

    const postRes = await invokeHttp(handler, "/oauth/brokered/finish", {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        cookie: cfinCookie,
        authorization: `Bearer ${OWNER_SESSION_TOKEN}`,
        origin: "https://tenant.example.test",
        "sec-fetch-site": "same-origin",
      },
      body: JSON.stringify({ intent: intentId, action: "confirm", csrfToken: inspected.csrfToken }), // secret-scan-ok: test fixture
    });
    expect(postRes.statusCode).toBe(200);
    expect(postRes.headers["set-cookie"]).toContain("Max-Age=0");
    return {
      cfinCookie,
      finishUrl: cb.headers.location,
      confirmBody: JSON.parse(postRes.body) as Record<string, unknown>,
    };
  }

  it("runs full Google flow: explicit start, pending collect, browser-bound confirm, partial consent, refresh+rotation, send token, prepareUse, and fail-safe disconnect", async () => {
    let capturedChallenge = "";
    let capturedVerifier = "";
    const client = makeFakeClient({
      start: vi.fn(async (input) => {
        capturedChallenge = input.pkceChallenge;
        expect(input.returnHost).toBe("tenant.example.test");
        expect(input.intentId).toMatch(/^[A-Za-z0-9_-]{32,128}$/);
        expect(input.capabilities).toEqual(["email.send", "calendar", "drive.picked"]);
        expect("loginHint" in input).toBe(false);
        return { authorizationUrl: "https://connect.example.test/go/tok123", expiresAt: Date.now() + 120_000 };
      }),
      collect: vi.fn(async (input) => {
        capturedVerifier = input.pkceVerifier;
        expect(input.handle).toBe(SECRET_HANDLE);
        const derivedChallenge = createHash("sha256").update(input.pkceVerifier, "ascii").digest("base64url");
        expect(derivedChallenge).toBe(capturedChallenge);
        return {
          connection: SECRET_BLOB_INITIAL,
          accessToken: SECRET_ACCESS_INITIAL,
          expiresAt: Date.now() + 3_600_000,
          scopes: [
            "openid",
            "https://www.googleapis.com/auth/gmail.send",
            "https://www.googleapis.com/auth/drive.file",
          ],
          // User unticked Calendar at consent -> capabilities decides!
          capabilities: ["email.send", "drive.picked"] as ConnectionClientCapability[],
          account: { email: TEST_EMAIL, id: "google-sub-1" },
        };
      }),
    });
    registerClientInPluginRegistry(client);

    const apiCalls: Array<{ url: string; auth: string | null }> = [];
    const fakeFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      apiCalls.push({ url, auth: headers.get("authorization") });
      return new Response(JSON.stringify({ id: "msg-1" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof globalThis.fetch;

    const { service, store, handler } = makeService({ fetch: fakeFetch });
    const caller = { sessionKey: "agent:main:chat-1", agentId: "main", projectId: "proj-1" };

    // 1. Start with empty options is refused (B1); explicit capabilities succeeds
    await expect(service.runtime.start({ adapter: "google-workspace", options: {}, caller })).rejects.toThrow(
      /Choose what to connect/i,
    );
    const started = await service.runtime.start({
      adapter: "google-workspace",
      options: { capabilities: ["email.send", "calendar", "drive.picked"] },
      caller,
    });
    expect(started).toMatchObject({
      clientKind: "brokered",
      authorizationUrl: "https://connect.example.test/go/tok123",
    });
    const intentId = String(started.connectionId);
    assertNoSecretsLeaked(started);

    // 2. Callback collects within 60s, stores pending Vault item (0 grants), drops pkceVerifier, redirects to finish
    await completeViaConfirmPage(handler, intentId);
    expect(store.getById(intentId)?.options.pkceVerifier).toBeUndefined();

    // 3. connection-status system entry delivered on confirm
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toMatchObject({
      sessionKey: "agent:main:chat-1",
      input: {
        kind: "system",
        type: "connection-status",
        data: { adapter: "google-workspace", status: "connected", accountEmail: TEST_EMAIL },
      },
    });
    assertNoSecretsLeaked(deliveries, [capturedVerifier]);

    // 4. list() reflects granted capabilities only (Calendar unticked -> absent!)
    const accounts = await service.runtime.list({ projectId: "proj-1" });
    expect(accounts).toHaveLength(1);
    const acct = accounts[0];
    expect(acct).toMatchObject({
      adapter: "google-workspace",
      clientKind: "brokered",
      accountEmail: TEST_EMAIL,
      grantedCapabilities: ["drive.picked", "email.send"],
      gives: ["email", "storage"],
    });
    expect(acct.capabilities.map((c) => c.id)).toEqual(["gmail", "drive"]);
    assertNoSecretsLeaked(accounts, [capturedVerifier]);

    // 5. Partial consent enforced: Calendar refused, Gmail send works via request + prepareUse + send token
    await expect(
      service.runtime.request({
        connectionRef: acct.connectionRef,
        capability: "calendar",
        method: "GET",
        path: "/calendar/v3/calendars/primary/events",
        caller,
      }),
    ).rejects.toThrow(/not granted/i);

    const reqRes = await service.runtime.request({
      connectionRef: acct.connectionRef,
      capability: "gmail",
      access: "readwrite",
      method: "POST",
      path: "/gmail/v1/users/me/messages/send",
      body: JSON.stringify({ raw: "abc" }),
      caller,
    });
    expect(reqRes.status).toBe(200);
    expect(apiCalls[0]?.auth).toBe(`Bearer ${SECRET_ACCESS_REFRESHED}`);

    // Rotated blob written back to Vault under sealedRefreshToken
    const storedAfterRotate = await vault.resolveForIntegration(
      {
        principalType: "integration",
        principalId: "google-workspace",
        projectId: "proj-1",
        consumer: "google-workspace",
        purpose: "test inspect",
      },
      acct.connectionRef.id,
    );
    expect(parseBrokeredConnectionBundle(storedAfterRotate, "google-workspace").connection).toBe(SECRET_BLOB_ROTATED);

    // 6. Step 1 (#1173) send token: purpose "send" succeeds with scopes; "mailbox" (and default) refuses
    const sendTok = await service.runtime.mailboxAccessToken({
      connectionRef: acct.connectionRef,
      purpose: "send",
    });
    expect(sendTok.accessToken).toBe(SECRET_ACCESS_REFRESHED);
    expect(sendTok.accountEmail).toBe(TEST_EMAIL);
    expect(sendTok.scopes).toEqual([
      "https://www.googleapis.com/auth/drive.file",
      "https://www.googleapis.com/auth/gmail.send",
      "openid",
    ]);

    await expect(
      service.runtime.mailboxAccessToken({ connectionRef: acct.connectionRef, purpose: "mailbox" }),
    ).rejects.toMatchObject({
      name: "ConnectionFailure",
      code: "needs_reconnect",
      message: "Google Workspace connection needs to be reconnected with the inbox option on",
    });
    await expect(service.runtime.mailboxAccessToken({ connectionRef: acct.connectionRef })).rejects.toMatchObject({
      name: "ConnectionFailure",
      code: "needs_reconnect",
      message: "Google Workspace connection needs to be reconnected with the inbox option on",
    });

    // 7. prepareUse + Vault broker projection works for Gmail and refuses mismatched consumer
    const prepared = await service.runtime.prepareUse({
      connectionRef: acct.connectionRef,
      capability: "gmail",
      access: "readwrite",
      transport: "proxy",
      caller,
    });
    expect(prepared.status).toBe("ready");
    const projectedToken = await projectConnectionBrokerMaterial({
      material: storedAfterRotate,
      binding: {
        id: prepared.bindingId,
        itemId: acct.connectionRef.id,
        consumer: "google-workspace",
        policy: {
          protocol: "http",
          transport: "proxy",
          scheme: "https",
          host: "gmail.googleapis.com",
          port: 443,
          methods: ["POST"],
          pathPrefixes: ["/gmail/v1/"],
          injection: { type: "bearer" },
          envAliases: ["GOOGLE_WORKSPACE_CLI_TOKEN"],
          allowPrivateNetwork: false,
          allowSameOriginRedirects: false,
          maxRequestBytes: 1024,
          maxResponseBytes: 1024,
          responseMode: "full",
        },
      } as unknown as VaultUseBinding,
      session: {
        itemId: acct.connectionRef.id,
        itemVersion: 2,
        consumer: "google-workspace",
      } as unknown as VaultUseSession,
      context: { consumer: "google-workspace" } as unknown as VaultAuthorizationContext,
    });
    expect(projectedToken.toString("utf8")).toBe(SECRET_ACCESS_REFRESHED);

    await expect(
      projectConnectionBrokerMaterial({
        material: storedAfterRotate,
        binding: {
          id: "b-bad",
          itemId: acct.connectionRef.id,
          consumer: "other-consumer",
        } as unknown as VaultUseBinding,
        session: {
          itemId: acct.connectionRef.id,
          itemVersion: 2,
          consumer: "other-consumer",
        } as unknown as VaultUseSession,
        context: { consumer: "other-consumer" } as unknown as VaultAuthorizationContext,
      }),
    ).rejects.toThrow(/requires the Google Workspace consumer/);

    // 8. Disconnect fails safe when revoke throws (even if localOnly: true is passed while client is present!)
    (client.revoke as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      Object.assign(new Error(`too many requests for ${SECRET_BLOB_ROTATED}`), { code: "rate_limited" }),
    );
    let disconnectErr: unknown;
    try {
      await service.runtime.disconnect({
        adapter: "google-workspace",
        credentialRef: { source: "vault", provider: "player-one", id: acct.connectionRef.id },
        caller,
        localOnly: true,
      });
    } catch (err) {
      disconnectErr = err;
    }
    expect(disconnectErr).toBeInstanceOf(Error);
    expect((disconnectErr as Error).message).toMatch(/Could not finish disconnecting.*try again/i);
    assertNoSecretsLeaked((disconnectErr as Error).message, [capturedVerifier]);
    expect(await service.runtime.list({ projectId: "proj-1" })).toHaveLength(1);

    // 9. Disconnect succeeds once revoke succeeds -> Vault item deleted!
    const disconnected = await service.runtime.disconnect({
      adapter: "google-workspace",
      credentialRef: { source: "vault", provider: "player-one", id: acct.connectionRef.id },
      caller,
    });
    expect(disconnected).toMatchObject({ status: "disconnected", remoteRevocation: "revoked" });
    expect(client.revoke).toHaveBeenCalledWith(
      expect.objectContaining({ adapter: "google-workspace", connection: SECRET_BLOB_ROTATED }),
    );
    expect(await service.runtime.list({ projectId: "proj-1" })).toHaveLength(0);
    assertNoSecretsLeaked(logs, [capturedVerifier]);
  });

  it("enforces pending collect, operator session, browser binding (__Host-cfin), GET never binds, CSRF/Origin checks, cancel, and 10-minute expiry", async () => {
    let now = 50_000_000;
    const client = makeFakeClient();
    registerClientInPluginRegistry(client);
    const { service, store, handler } = makeService({ now: () => now });
    const caller = { sessionKey: "agent:main:chat-sec", agentId: "main", projectId: "proj-1" };

    // --- Scenario A: No session at callback -> collects within 60s, leaves pending (0 grants, not announced), sign-in then confirm binds ---
    const startedA = await service.runtime.start({
      adapter: "google-workspace",
      options: { capabilities: ["email.send", "calendar"] },
      caller,
    });
    const intentA = String(startedA.connectionId);
    const cbA = await invokeHttp(
      handler,
      `/oauth/brokered/callback?intent=${encodeURIComponent(intentA)}&handle=${encodeURIComponent(SECRET_HANDLE)}`,
    );
    expect(cbA.statusCode).toBe(303);
    expect(cbA.headers.location).toBe(`/connections/finish?intent=${encodeURIComponent(intentA)}`);
    expect(cbA.headers.location).not.toContain("handle=");
    expect(client.collect).toHaveBeenCalledTimes(1); // collected immediately within 60s without session!
    expect(store.getById(intentA)?.options.pkceVerifier).toBeUndefined(); // PKCE verifier dropped!
    expect(await service.runtime.list({ projectId: "proj-1" })).toHaveLength(0); // not bound!
    expect(deliveries).toHaveLength(0); // nothing announced!
    const cfinA = extractCookiePair(cbA.headers["set-cookie"]);
    const finishApiA = `/oauth/brokered/finish?intent=${encodeURIComponent(intentA)}`;

    // Verify pending Vault item has literally ZERO grants (initialAccess: "none")!
    const pendingItemId = String(store.getById(intentA)?.options.pendingVaultItemId);
    const pendingGrants = await vault.listItemGrants(
      {
        principalType: "operator",
        principalId: "connections",
        consumer: "connections",
        purpose: "audit",
        operator: true,
      },
      pendingItemId,
    );
    expect(pendingGrants).toHaveLength(0);

    // GET finish with no session -> 401 sign-in prompt, NOT bound!
    const noSessGet = await invokeHttp(handler, finishApiA, { headers: { cookie: cfinA } });
    expect(noSessGet.statusCode).toBe(401);
    expect(noSessGet.body).toContain("Sign in to this install to finish connecting");
    expect(noSessGet.body).toContain(`/connections/finish?intent=${encodeURIComponent(intentA)}`);
    expect(await service.runtime.list({ projectId: "proj-1" })).toHaveLength(0);

    // Session for ANOTHER install -> 401 on GET and POST, NOT bound!
    const otherInstallGet = await invokeHttp(handler, finishApiA, {
      headers: { cookie: cfinA, authorization: `Bearer ${OTHER_INSTALL_TOKEN}` },
    });
    expect(otherInstallGet.statusCode).toBe(401);
    const otherInstallPost = await invokeHttp(handler, "/oauth/brokered/finish", {
      method: "POST",
      headers: {
        cookie: cfinA,
        authorization: `Bearer ${OTHER_INSTALL_TOKEN}`,
        origin: "https://tenant.example.test",
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
      },
      body: JSON.stringify({ intent: intentA, action: "confirm", csrfToken: "any" }),
    });
    expect(otherInstallPost.statusCode).toBe(401);
    expect(await service.runtime.list({ projectId: "proj-1" })).toHaveLength(0);

    // GET finish WITH owner session -> renders confirm page, NEVER binds on GET!
    const ownerGetHtml = await invokeHttp(handler, finishApiA, {
      headers: { cookie: cfinA, authorization: `Bearer ${OWNER_SESSION_TOKEN}` },
    });
    expect(ownerGetHtml.statusCode).toBe(200);
    expect(ownerGetHtml.body).toContain(`Connect ${TEST_EMAIL} to this install?`);
    expect(ownerGetHtml.body).toContain("Send Gmail");
    expect(await service.runtime.list({ projectId: "proj-1" })).toHaveLength(0);

    // Fetch JSON to grab bound CSRF token
    const ownerGetJson = await invokeHttp(handler, finishApiA, {
      headers: { accept: "application/json", cookie: cfinA, authorization: `Bearer ${OWNER_SESSION_TOKEN}` },
    });
    const csrfA = (JSON.parse(ownerGetJson.body) as { csrfToken: string }).csrfToken;

    // POST without Origin -> 403, NOT bound
    const noOrigin = await invokeHttp(handler, "/oauth/brokered/finish", {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        cookie: cfinA,
        authorization: `Bearer ${OWNER_SESSION_TOKEN}`,
      },
      body: JSON.stringify({ intent: intentA, action: "confirm", csrfToken: csrfA }),
    });
    expect(noOrigin.statusCode).toBe(403);

    // POST with wrong Origin -> 403, NOT bound
    const wrongOrigin = await invokeHttp(handler, "/oauth/brokered/finish", {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        cookie: cfinA,
        authorization: `Bearer ${OWNER_SESSION_TOKEN}`,
        origin: "https://evil.example.test",
        "sec-fetch-site": "same-origin",
      },
      body: JSON.stringify({ intent: intentA, action: "confirm", csrfToken: csrfA }),
    });
    expect(wrongOrigin.statusCode).toBe(403);

    // POST with Sec-Fetch-Site: cross-site -> 403, NOT bound
    const crossSite = await invokeHttp(handler, "/oauth/brokered/finish", {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        cookie: cfinA,
        authorization: `Bearer ${OWNER_SESSION_TOKEN}`,
        origin: "https://tenant.example.test",
        "sec-fetch-site": "cross-site",
      },
      body: JSON.stringify({ intent: intentA, action: "confirm", csrfToken: csrfA }),
    });
    expect(crossSite.statusCode).toBe(403);

    // POST with wrong CSRF -> 403, NOT bound
    const badCsrf = await invokeHttp(handler, "/oauth/brokered/finish", {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        cookie: cfinA,
        authorization: `Bearer ${OWNER_SESSION_TOKEN}`,
        origin: "https://tenant.example.test",
        "sec-fetch-site": "same-origin",
      },
      body: JSON.stringify({ intent: intentA, action: "confirm", csrfToken: "wrong-csrf" }),
    });
    expect(badCsrf.statusCode).toBe(403);
    expect(await service.runtime.list({ projectId: "proj-1" })).toHaveLength(0);

    // Valid confirm POST binds!
    const okPost = await invokeHttp(handler, "/oauth/brokered/finish", {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        cookie: cfinA,
        authorization: `Bearer ${OWNER_SESSION_TOKEN}`,
        origin: "https://tenant.example.test",
        "sec-fetch-site": "same-origin",
      },
      body: JSON.stringify({ intent: intentA, action: "confirm", csrfToken: csrfA }),
    });
    expect(okPost.statusCode).toBe(200);
    expect(await service.runtime.list({ projectId: "proj-1" })).toHaveLength(1);
    expect(deliveries).toHaveLength(1);

    // --- Scenario B: Finish URL forwarded to another browser -> fails (403), burns pending item, and revokes! ---
    (client.revoke as ReturnType<typeof vi.fn>).mockClear();
    const startedB = await service.runtime.start({
      adapter: "dropbox",
      options: { capabilities: ["storage"] },
      caller,
    });
    const intentB = String(startedB.connectionId);
    const cbB = await invokeHttp(
      handler,
      `/oauth/brokered/callback?intent=${encodeURIComponent(intentB)}&handle=${encodeURIComponent(SECRET_HANDLE)}`,
    );
    expect(cbB.headers.location).toBe(`/connections/finish?intent=${encodeURIComponent(intentB)}`);
    const cfinB = extractCookiePair(cbB.headers["set-cookie"]);
    const finishApiB = `/oauth/brokered/finish?intent=${encodeURIComponent(intentB)}`;
    const forwardedGet = await invokeHttp(handler, finishApiB, {
      headers: { accept: "application/json", authorization: `Bearer ${OWNER_SESSION_TOKEN}` }, // NO __Host-cfin cookie!
    });
    expect(forwardedGet.statusCode).toBe(403);
    expect(client.revoke).toHaveBeenCalledTimes(1);
    expect(store.getById(intentB)?.status).toBe("failed");
    // Original browser can no longer confirm because pending item was burned!
    const afterBurn = await invokeHttp(handler, finishApiB, {
      headers: { accept: "application/json", cookie: cfinB, authorization: `Bearer ${OWNER_SESSION_TOKEN}` },
    });
    expect(afterBurn.statusCode).toBe(404);

    // --- Scenario C: Cancel revokes and deletes pending result ---
    (client.revoke as ReturnType<typeof vi.fn>).mockClear();
    const startedC = await service.runtime.start({
      adapter: "dropbox",
      options: { capabilities: ["storage"] },
      caller,
    });
    const intentC = String(startedC.connectionId);
    const cbC = await invokeHttp(
      handler,
      `/oauth/brokered/callback?intent=${encodeURIComponent(intentC)}&handle=${encodeURIComponent(SECRET_HANDLE)}`,
    );
    expect(cbC.headers.location).toBe(`/connections/finish?intent=${encodeURIComponent(intentC)}`);
    const cfinC = extractCookiePair(cbC.headers["set-cookie"]);
    const inspectC = await invokeHttp(handler, `/oauth/brokered/finish?intent=${encodeURIComponent(intentC)}`, {
      headers: { accept: "application/json", cookie: cfinC, authorization: `Bearer ${OWNER_SESSION_TOKEN}` },
    });
    const csrfC = (JSON.parse(inspectC.body) as { csrfToken: string }).csrfToken;
    const cancelPost = await invokeHttp(handler, "/oauth/brokered/finish", {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        cookie: cfinC,
        authorization: `Bearer ${OWNER_SESSION_TOKEN}`,
        origin: "https://tenant.example.test",
        "sec-fetch-site": "same-origin",
      },
      body: JSON.stringify({ intent: intentC, action: "cancel", csrfToken: csrfC }),
    });
    expect(cancelPost.statusCode).toBe(200);
    expect(client.revoke).toHaveBeenCalledTimes(1);
    expect(store.getById(intentC)?.status).toBe("failed");
    expect(store.getById(intentC)?.errorCode).toBe("cancelled");

    // --- Scenario D: Pending result expires after 10 minutes, is deleted, and gets a revoke ---
    (client.revoke as ReturnType<typeof vi.fn>).mockClear();
    const startedD = await service.runtime.start({
      adapter: "onedrive",
      options: { capabilities: ["storage"] },
      caller,
    });
    const intentD = String(startedD.connectionId);
    const cbD = await invokeHttp(
      handler,
      `/oauth/brokered/callback?intent=${encodeURIComponent(intentD)}&handle=${encodeURIComponent(SECRET_HANDLE)}`,
    );
    const pendingIdD = String(store.getById(intentD)?.options.pendingVaultItemId);
    now += PENDING_CONFIRM_TTL_MS + 1_000;
    const swept = await service.sweepExpiredPendingBrokered();
    expect(swept).toBe(1);
    expect(client.revoke).toHaveBeenCalledTimes(1);
    expect(store.getById(intentD)?.status).toBe("expired");
    expect(store.getById(intentD)?.options.pkceVerifier).toBeUndefined();
    await expect(
      vault.getManagedItem(
        {
          principalType: "operator",
          principalId: "connections",
          consumer: "connections",
          purpose: "audit",
          operator: true,
        },
        pendingIdD,
      ),
    ).rejects.toThrow();
    expect(cbD.headers.location).toBe(`/connections/finish?intent=${encodeURIComponent(intentD)}`);
    const expiredGet = await invokeHttp(handler, `/oauth/brokered/finish?intent=${encodeURIComponent(intentD)}`, {
      headers: {
        accept: "application/json",
        cookie: extractCookiePair(cbD.headers["set-cookie"]),
        authorization: `Bearer ${OWNER_SESSION_TOKEN}`,
      },
    });
    expect(expiredGet.statusCode).toBe(410);
  });

  it("supports brokered Dropbox, OneDrive (cloudDriveAccessToken), and Microsoft 365 Outlook send with scope check", async () => {
    const client = makeFakeClient();
    registerClientInPluginRegistry(client);

    const { service, handler } = makeService();
    const caller = { sessionKey: CONNECTIONS_PAGE_SESSION, agentId: "main" };

    for (const [adapter, capabilities] of [
      ["dropbox", ["storage"]],
      ["onedrive", ["storage"]],
      ["microsoft-365", ["email.send"]],
    ] as const) {
      const started = await service.runtime.start({ adapter, options: { capabilities: [...capabilities] }, caller });
      await completeViaConfirmPage(handler, String(started.connectionId));
    }

    const accounts = await service.runtime.list();
    const dropboxAcct = accounts.find((a) => a.adapter === "dropbox")!;
    const onedriveAcct = accounts.find((a) => a.adapter === "onedrive")!;
    const m365Acct = accounts.find((a) => a.adapter === "microsoft-365")!;

    const dbxTok = await service.runtime.cloudDriveAccessToken({
      provider: "dropbox",
      connectionId: dropboxAcct.connectionRef.id,
      caller,
    });
    expect(dbxTok.accessToken).toBe(SECRET_ACCESS_REFRESHED);

    const odTok = await service.runtime.cloudDriveAccessToken({
      provider: "onedrive",
      connectionId: onedriveAcct.connectionRef.id,
      caller,
    });
    expect(odTok.accessToken).toBe(SECRET_ACCESS_REFRESHED);

    const m365SendTok = await service.runtime.mailboxAccessToken({
      connectionRef: m365Acct.connectionRef,
      purpose: "send",
    });
    expect(m365SendTok.accessToken).toBe(SECRET_ACCESS_REFRESHED);
    expect(m365SendTok.scopes).toContain("Mail.Send");
    await expect(
      service.runtime.mailboxAccessToken({ connectionRef: m365Acct.connectionRef, purpose: "mailbox" }),
    ).rejects.toMatchObject({ name: "ConnectionFailure", code: "needs_reconnect" });

    assertNoSecretsLeaked(logs);
  });

  it("refuses brokered send token as ConnectionFailure(missing_capability) when Mail.Send or gmail.send scope is absent", async () => {
    const client = makeFakeClient({
      collect: vi.fn(async () => ({
        connection: SECRET_BLOB_INITIAL,
        accessToken: SECRET_ACCESS_INITIAL,
        expiresAt: Date.now() + 3_600_000,
        scopes: ["openid", "email"], // missing gmail.send / Mail.Send!
        capabilities: ["email.send"] as ConnectionClientCapability[],
        account: { email: TEST_EMAIL, id: "acct-no-scope" },
      })),
    });
    registerClientInPluginRegistry(client);

    const { service, handler } = makeService();
    const caller = { sessionKey: CONNECTIONS_PAGE_SESSION, agentId: "main" };

    for (const adapter of ["google-workspace", "microsoft-365"] as const) {
      const started = await service.runtime.start({ adapter, options: { capabilities: ["email.send"] }, caller });
      await completeViaConfirmPage(handler, String(started.connectionId));
    }

    const accounts = await service.runtime.list();
    const gAcct = accounts.find((a) => a.adapter === "google-workspace")!;
    const mAcct = accounts.find((a) => a.adapter === "microsoft-365")!;

    await expect(
      service.runtime.mailboxAccessToken({ connectionRef: gAcct.connectionRef, purpose: "send" }),
    ).rejects.toMatchObject({ name: "ConnectionFailure", code: "missing_capability" });
    await expect(
      service.runtime.mailboxAccessToken({ connectionRef: mAcct.connectionRef, purpose: "send" }),
    ).rejects.toMatchObject({ name: "ConnectionFailure", code: "missing_capability" });
  });

  it("refuses brokered send token as ConnectionFailure(missing_capability) when scope is present but email.send capability is absent", async () => {
    const client = makeFakeClient({
      collect: vi.fn(async ({ adapter }) => ({
        connection: SECRET_BLOB_INITIAL,
        accessToken: SECRET_ACCESS_INITIAL,
        expiresAt: Date.now() + 3_600_000,
        scopes:
          adapter === "google-workspace"
            ? [
                "openid",
                "email",
                "https://www.googleapis.com/auth/gmail.send",
                "https://www.googleapis.com/auth/calendar.events",
              ]
            : ["openid", "email", "Mail.Send"],
        // Scopes contain send, but capabilities omit email.send!
        capabilities: (adapter === "google-workspace" ? ["calendar"] : []) as ConnectionClientCapability[],
        account: { email: TEST_EMAIL, id: "acct-no-cap" },
      })),
    });
    registerClientInPluginRegistry(client);

    const { service, handler } = makeService();
    const caller = { sessionKey: CONNECTIONS_PAGE_SESSION, agentId: "main" };

    const gStart = await service.runtime.start({
      adapter: "google-workspace",
      options: { capabilities: ["calendar"] },
      caller,
    });
    await completeViaConfirmPage(handler, String(gStart.connectionId));
    const mStart = await service.runtime.start({
      adapter: "microsoft-365",
      options: { capabilities: ["email.send"] },
      caller,
    });
    await completeViaConfirmPage(handler, String(mStart.connectionId));

    const accounts = await service.runtime.list();
    const gAcct = accounts.find((a) => a.adapter === "google-workspace")!;
    const mAcct = accounts.find((a) => a.adapter === "microsoft-365")!;

    await expect(
      service.runtime.mailboxAccessToken({ connectionRef: gAcct.connectionRef, purpose: "send" }),
    ).rejects.toMatchObject({ name: "ConnectionFailure", code: "missing_capability" });
    await expect(
      service.runtime.mailboxAccessToken({ connectionRef: mAcct.connectionRef, purpose: "send" }),
    ).rejects.toMatchObject({ name: "ConnectionFailure", code: "missing_capability" });
  });

  it("sweeps expired pending brokered connections automatically on startup and every 2 minutes with no other activity", async () => {
    vi.useFakeTimers();
    const baseTime = 1_760_000_000_000;
    vi.setSystemTime(baseTime);
    const client = makeFakeClient();
    registerClientInPluginRegistry(client);
    const { service, store, handler } = makeService({ now: () => Date.now() });
    const caller = { sessionKey: "agent:main:chat-sweep", agentId: "main" };

    // 1. Create an abandoned pending item and advance past its 10-minute TTL before scheduler starts (startup sweep)
    const started1 = await service.runtime.start({
      adapter: "dropbox",
      options: { capabilities: ["storage"] },
      caller,
    });
    const intent1 = String(started1.connectionId);
    await invokeHttp(
      handler,
      `/oauth/brokered/callback?intent=${encodeURIComponent(intent1)}&handle=${encodeURIComponent(SECRET_HANDLE)}`,
    );
    const pendingVaultId1 = String(store.getById(intent1)?.options.pendingVaultItemId);
    vi.setSystemTime(baseTime + PENDING_CONNECTIONS_SWEEP_INTERVAL_MS * 6); // +12 min

    const scheduler = startMaintenanceScheduler({
      jobs: [pendingConnectionsSweepJob(() => service.sweepExpiredPendingBrokered())],
    });
    try {
      // Startup tick runs immediately (initialDelayMs: 0) with ZERO list/callback/finish calls!
      await vi.advanceTimersByTimeAsync(1_000);
      expect(client.revoke).toHaveBeenCalledTimes(1);
      expect(store.getById(intent1)?.status).toBe("expired");
      await expect(
        vault.getManagedItem(
          {
            principalType: "operator",
            principalId: "connections",
            consumer: "connections",
            purpose: "audit",
            operator: true,
          },
          pendingVaultId1,
        ),
      ).rejects.toThrow();

      // 2. Create a second abandoned pending item while scheduler is running; periodic 2-minute tick sweeps it
      (client.revoke as ReturnType<typeof vi.fn>).mockClear();
      const started2 = await service.runtime.start({
        adapter: "onedrive",
        options: { capabilities: ["storage"] },
        caller,
      });
      const intent2 = String(started2.connectionId);
      await invokeHttp(
        handler,
        `/oauth/brokered/callback?intent=${encodeURIComponent(intent2)}&handle=${encodeURIComponent(SECRET_HANDLE)}`,
      );
      const pendingVaultId2 = String(store.getById(intent2)?.options.pendingVaultItemId);

      // Advance past 10 minutes + one 2-minute sweep interval with ZERO list/callback/finish calls
      await vi.advanceTimersByTimeAsync(PENDING_CONFIRM_TTL_MS + PENDING_CONNECTIONS_SWEEP_INTERVAL_MS);
      expect(client.revoke).toHaveBeenCalledTimes(1);
      expect(store.getById(intent2)?.status).toBe("expired");
      await expect(
        vault.getManagedItem(
          {
            principalType: "operator",
            principalId: "connections",
            consumer: "connections",
            purpose: "audit",
            operator: true,
          },
          pendingVaultId2,
        ),
      ).rejects.toThrow();
    } finally {
      await scheduler.stop();
      vi.useRealTimers();
    }
  });

  it("requires explicit local removal when no client plugin is registered for a brokered item", async () => {
    const client = makeFakeClient();
    registerClientInPluginRegistry(client);
    const { service, handler } = makeService();
    const caller = { sessionKey: CONNECTIONS_PAGE_SESSION, agentId: "main" };

    const started = await service.runtime.start({
      adapter: "google-workspace",
      options: { capabilities: ["email.send"] },
      caller,
    });
    await completeViaConfirmPage(handler, String(started.connectionId));
    const [acct] = await service.runtime.list();
    expect(acct.clientAvailable).toBeUndefined();

    // Unload the plugin (empty plugin registry -> no client registered)
    registerClientInPluginRegistry(undefined);
    const [acctWithoutClient] = await service.runtime.list();
    expect(acctWithoutClient.clientAvailable).toBe(false);

    // Ordinary disconnect refuses with ConnectionFailure("client_unavailable") and keeps Vault item
    await expect(
      service.runtime.disconnect({
        adapter: "google-workspace",
        credentialRef: { source: "vault", provider: "player-one", id: acct.connectionRef.id },
        caller,
      }),
    ).rejects.toMatchObject({
      name: "ConnectionFailure",
      code: "client_unavailable",
      message:
        "Remove from this install. Player One's connect service couldn't be reached, so also remove Player One from your Google account's permissions page.",
    });
    expect(await service.runtime.list()).toHaveLength(1);

    // Explicit localOnly removal deletes the Vault item
    const removed = await service.runtime.disconnect({
      adapter: "google-workspace",
      credentialRef: { source: "vault", provider: "player-one", id: acct.connectionRef.id },
      caller,
      localOnly: true,
    });
    expect(removed).toMatchObject({ status: "disconnected", remoteRevocation: "skipped_client_unavailable" });
    expect(await service.runtime.list()).toHaveLength(0);
  });

  it("handles unknown intents, error callbacks (dropping pkceVerifier), and ensures Connect cards mint nothing until opened", async () => {
    const reason = "Connect your own AI provider first to enable one-click Google sign-in.";
    const client = makeFakeClient({
      mayOffer: ({ adapter }) => (adapter === "google-workspace" ? { offer: false, reason } : { offer: true }),
    });
    registerClientInPluginRegistry(client);

    const { service, store, handler } = makeService();
    const caller = { sessionKey: "agent:main:chat-3", agentId: "main" };

    // Connect cards never call client.start(); main gets the Google setup offer when brokered is unavailable,
    // keeping brokered.reason on the entry, while a non-setup agent gets the Connections page link with the reason.
    const tool = createConnectionsTool(
      { agentId: "main", sessionKey: "agent:main:chat-4", senderIsOwner: true },
      { getRuntime: () => service.runtime, getProjectId: () => "proj-1", getEmailAccounts: () => [] },
    );
    const listResult = await tool.execute("call-1", { action: "list" });
    expect(client.start).not.toHaveBeenCalled();
    const listPayload = listResult.details as {
      notConnected: Array<{
        adapter: string;
        brokered?: unknown;
        setupNote?: string;
        connectCard: {
          title?: string;
          finalActions?: string[];
          components: Array<{ text?: string; href?: string; label?: string }>;
        };
      }>;
    };
    const googleEntry = listPayload.notConnected.find((e) => e.adapter === "google-workspace")!;
    expect(googleEntry.brokered).toEqual({ offered: false, reason });
    expect(googleEntry.setupNote).toContain("google-workspace");
    expect(googleEntry.connectCard.finalActions).toEqual(["set_up_together", "set_up_myself"]);

    const workerTool = createConnectionsTool(
      { agentId: "worker", sessionKey: "agent:worker:chat-4", senderIsOwner: true },
      { getRuntime: () => service.runtime, getProjectId: () => "proj-1", getEmailAccounts: () => [] },
    );
    const workerListResult = await workerTool.execute("call-1b", { action: "list" });
    const workerPayload = workerListResult.details as typeof listPayload;
    const workerGoogle = workerPayload.notConnected.find((e) => e.adapter === "google-workspace")!;
    expect(workerGoogle.brokered).toEqual({ offered: false, reason });
    expect(workerGoogle.connectCard.components.some((c) => c.text === reason)).toBe(true);
    expect(
      workerGoogle.connectCard.components.some((c) => c.href === "/admin/connections?connect=google-workspace"),
    ).toBe(true);

    const dropboxEntry = listPayload.notConnected.find((e) => e.adapter === "dropbox")!;
    expect(dropboxEntry.brokered).toMatchObject({ offered: true, clientId: "managed-oauth" });
    expect(
      dropboxEntry.connectCard.components.some(
        (c) => c.text === "Dropbox is not connected yet. Sign in in your browser: no app setup needed.",
      ),
    ).toBe(true);
    expect(dropboxEntry.connectCard.components.some((c) => c.href === "/admin/connections?connect=dropbox")).toBe(true);
    expect(client.start).not.toHaveBeenCalled();

    // Unknown and invalid intents
    const unknown = await invokeHttp(
      handler,
      `/oauth/brokered/callback?intent=${"x".repeat(43)}&handle=${SECRET_HANDLE}`,
    );
    expect(unknown.statusCode).toBe(303);
    expect(unknown.headers.location).toBe("/oauth/brokered/result?status=not_found");
    expect(unknown.headers["cache-control"]).toBe("no-store");
    expect(unknown.headers["referrer-policy"]).toBe("no-referrer");

    const invalid = await invokeHttp(handler, "/oauth/brokered/callback?intent=short&handle=bad");
    expect(invalid.statusCode).toBe(303);
    expect(invalid.headers.location).toBe("/oauth/brokered/result?status=invalid");

    // Error callback completes intent as failed, drops pkceVerifier, and delivers connection-status failure
    const started = await service.runtime.start({ adapter: "dropbox", options: { capabilities: ["storage"] }, caller });
    const intentId = String(started.connectionId);
    const denied = await invokeHttp(
      handler,
      `/oauth/brokered/callback?intent=${encodeURIComponent(intentId)}&error=access_denied`,
    );
    expect(denied.statusCode).toBe(303);
    expect(denied.headers.location).toBe("/oauth/brokered/result?status=denied&adapter=dropbox");
    expect(store.getById(intentId)?.options.pkceVerifier).toBeUndefined();
    expect(deliveries).toContainEqual(
      expect.objectContaining({
        sessionKey: "agent:main:chat-3",
        input: expect.objectContaining({
          kind: "system",
          type: "connection-status",
          data: expect.objectContaining({
            adapter: "dropbox",
            status: "failed",
            errorCode: "access_denied",
          }),
        }),
      }),
    );

    // Replaying a failed intent does not call collect
    const replay = await invokeHttp(
      handler,
      `/oauth/brokered/callback?intent=${encodeURIComponent(intentId)}&handle=${SECRET_HANDLE}`,
    );
    expect(replay.statusCode).toBe(303);
    expect(replay.headers.location).toBe("/oauth/brokered/result?status=failed&adapter=dropbox");
    expect(client.collect).not.toHaveBeenCalled();

    // Brokered start refused for google-workspace with reason
    await expect(
      service.runtime.start({
        adapter: "google-workspace",
        options: { capabilities: ["email.send"] },
        caller: { sessionKey: "agent:main:chat-4", agentId: "main", projectId: "proj-1" },
      }),
    ).rejects.toThrow(reason);

    // Own-app Dropbox and own-app Google send token still work unchanged
    const saved = await saveUserPromptVaultCredential(
      {
        name: "dropbox-own-app",
        value: "own-app-secret-value",
        agentId: "main",
        projectId: "proj-1",
        fieldId: "credentialRef",
        title: "Dropbox app secret",
        kind: "credential-bundle",
        tags: ["dropbox", "oauth-client", "cloud-drive"],
      },
      { service: vault },
    );
    const ownAppStarted = await service.runtime.start({
      adapter: "dropbox",
      credentialRef: saved.ref,
      options: { clientId: "own-dropbox-key" },
      caller: { sessionKey: "agent:main:chat-4", agentId: "main", projectId: "proj-1" },
    });
    expect(String(ownAppStarted.authorizationUrl)).toContain("https://www.dropbox.com/oauth2/authorize");
    expect(ownAppStarted.clientKind).toBeUndefined();

    const ownGoogleBundle = serializeGoogleWorkspaceOAuthBundle({
      clientId: "own-google-cid",
      clientSecret: "own-google-csec", // secret-scan-ok: test fixture
      refreshToken: "own-google-rtok", // secret-scan-ok: test fixture
      scopes: ["openid", "https://www.googleapis.com/auth/gmail.send"],
      accountEmail: TEST_EMAIL,
    });
    const ownGoogleItem = await vault.createItem(
      {
        principalType: "operator",
        principalId: "connections",
        consumer: "connections",
        purpose: "seed own-app google",
        operator: true,
      },
      {
        metadata: {
          title: "Own-app Google",
          kind: "oauth-bundle",
          tags: ["google-workspace"],
          aliases: [],
          provenance: {
            sourceType: "google-workspace-oauth",
            sourceId: "google-workspace-oauth:seed",
            provider: "google-workspace",
            accountHint: TEST_EMAIL,
          },
        },
        material: ownGoogleBundle,
      },
    );
    await vault.grantItem(
      {
        principalType: "operator",
        principalId: "connections",
        consumer: "connections",
        purpose: "grant runtime",
        operator: true,
      },
      { itemId: ownGoogleItem.id, principalType: "integration", principalId: "google-workspace", actions: ["use"] },
    );
    const ownGoogleService = makeService({
      fetch: vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              access_token: "own-send-tok", // secret-scan-ok: test fixture
              expires_in: 3600,
              token_type: "Bearer",
            }),
            { status: 200 },
          ),
      ) as unknown as typeof globalThis.fetch,
    }).service;
    const ownSendTok = await ownGoogleService.runtime.mailboxAccessToken({
      connectionRef: {
        source: "connection",
        provider: "player-one",
        adapter: "google-workspace",
        id: ownGoogleItem.id,
      },
      purpose: "send",
    });
    expect(ownSendTok.accessToken).toBe("own-send-tok");
    expect(ownSendTok.scopes).toEqual(["https://www.googleapis.com/auth/gmail.send", "openid"]);
    assertNoSecretsLeaked(logs);
  });

  // Review (arc-coder, at e37ceedd): a pending item must be unusable by agents and the gateway until confirmed.
  it("X1: a pending brokered item is refused by request, prepareUse, mailbox tokens and agent Vault access", async () => {
    const client = makeFakeClient();
    registerClientInPluginRegistry(client);
    const { service, store, handler } = makeService();
    const caller = { sessionKey: "agent:main:chat-x1", agentId: "main", projectId: "proj-1" };
    const started = await service.runtime.start({
      adapter: "google-workspace",
      options: { capabilities: ["email.send", "calendar"] },
      caller,
    });
    const intent = String(started.connectionId);
    const cb = await invokeHttp(
      handler,
      `/oauth/brokered/callback?intent=${encodeURIComponent(intent)}&handle=${encodeURIComponent(SECRET_HANDLE)}`,
    );
    expect(cb.statusCode).toBe(303);
    const pendingId = String(store.getById(intent)?.options.pendingVaultItemId);
    expect(pendingId).toBeTruthy();
    const ref = { source: "connection", provider: "player-one", adapter: "google-workspace", id: pendingId } as const;

    await expect(
      service.runtime.request({
        connectionRef: ref,
        capability: "gmail",
        access: "readwrite",
        method: "POST",
        path: "/gmail/v1/users/me/messages/send",
        caller,
      } as never),
    ).rejects.toThrow();
    await expect(
      service.runtime.prepareUse({
        connectionRef: ref,
        capability: "gmail",
        access: "readwrite",
        transport: "proxy",
        caller,
      } as never),
    ).rejects.toThrow();
    await expect(
      service.runtime.mailboxAccessToken({ connectionRef: ref, purpose: "send" } as never),
    ).rejects.toThrow();
    const agentAccess = await vault
      .checkItemAccess(
        {
          principalType: "agent",
          principalId: "main",
          projectId: "proj-1",
          consumer: "google-workspace",
          purpose: "review",
        } as never,
        { itemId: pendingId, mode: "use" },
      )
      .catch(() => ({ allowed: false }));
    expect(agentAccess.allowed).toBe(false);
    expect(client.accessToken).not.toHaveBeenCalled();
  });

  it("redirects /oauth/brokered/callback 303 straight to /connections/finish?intent=... with no handle", async () => {
    const client = makeFakeClient();
    registerClientInPluginRegistry(client);
    const { service, handler } = makeService();
    const caller = { sessionKey: "agent:main:chat-spa-redirect", agentId: "main", projectId: "proj-1" };
    const started = await service.runtime.start({
      adapter: "google-workspace",
      options: { capabilities: ["email.send"] },
      caller,
    });
    const intentId = String(started.connectionId);

    const cb = await invokeHttp(
      handler,
      `/oauth/brokered/callback?intent=${encodeURIComponent(intentId)}&handle=${encodeURIComponent(SECRET_HANDLE)}`,
    );
    expect(cb.handled).toBe(true);
    expect(cb.statusCode).toBe(303);
    expect(cb.headers.location).toBe(`/connections/finish?intent=${encodeURIComponent(intentId)}`);
    const redirectUrl = new URL(cb.headers.location, "https://tenant.example.test");
    expect(redirectUrl.pathname).toBe("/connections/finish");
    expect(redirectUrl.searchParams.get("intent")).toBe(intentId);
    expect(redirectUrl.searchParams.has("handle")).toBe(false);
    expect(cb.headers.location).not.toContain(SECRET_HANDLE);
    expect(cb.headers["cache-control"]).toBe("no-store");
    expect(cb.headers["referrer-policy"]).toBe("no-referrer");
    expect(cb.headers["set-cookie"]).toMatch(
      /^__Host-cfin=[A-Za-z0-9_-]+; HttpOnly; Secure; SameSite=Lax; Path=\/; Max-Age=600$/,
    );

    // Idempotent repeat callback while pending also redirects straight to /connections/finish with no handle.
    const repeat = await invokeHttp(
      handler,
      `/oauth/brokered/callback?intent=${encodeURIComponent(intentId)}&handle=${encodeURIComponent(SECRET_HANDLE)}`,
    );
    expect(repeat.statusCode).toBe(303);
    expect(repeat.headers.location).toBe(`/connections/finish?intent=${encodeURIComponent(intentId)}`);
    expect(repeat.headers.location).not.toContain("handle");
    expect(repeat.headers.location).not.toContain(SECRET_HANDLE);
  });

  it("reconnects brokered Dropbox and OneDrive items via credentialRef", async () => {
    const client = makeFakeClient();
    registerClientInPluginRegistry(client);

    const { service, handler } = makeService();
    const caller = { sessionKey: CONNECTIONS_PAGE_SESSION, agentId: "main" };

    for (const adapter of ["dropbox", "onedrive"] as const) {
      const initial = await service.runtime.start({ adapter, options: { capabilities: ["storage"] }, caller });
      await completeViaConfirmPage(handler, String(initial.connectionId));
    }

    const accounts = await service.runtime.list();
    for (const adapter of ["dropbox", "onedrive"] as const) {
      const account = accounts.find((entry) => entry.adapter === adapter)!;
      const reconnected = await service.runtime.start({
        adapter,
        credentialRef: { source: "vault", provider: "player-one", id: account.connectionRef.id },
        options: { capabilities: ["storage"] },
        caller,
      });
      expect(reconnected).toMatchObject({
        clientKind: "brokered",
        capabilities: ["storage"],
      });
      expect(String(reconnected.authorizationUrl)).toContain("https://connect.example.test/go/");
      await completeViaConfirmPage(handler, String(reconnected.connectionId));
    }
    // Reconnect replaces in place rather than creating duplicate rows.
    const afterAccounts = await service.runtime.list();
    expect(afterAccounts.filter((entry) => entry.adapter === "dropbox")).toHaveLength(1);
    expect(afterAccounts.filter((entry) => entry.adapter === "onedrive")).toHaveLength(1);
    assertNoSecretsLeaked(logs);
  });

  it("reconnects a brokered Google Workspace item via credentialRef without services", async () => {
    const client = makeFakeClient();
    registerClientInPluginRegistry(client);

    const { service, handler } = makeService();
    const caller = { sessionKey: CONNECTIONS_PAGE_SESSION, agentId: "main" };

    const initial = await service.runtime.start({
      adapter: "google-workspace",
      options: { capabilities: ["email.send"] },
      caller,
    });
    await completeViaConfirmPage(handler, String(initial.connectionId));

    const accounts = await service.runtime.list();
    const googleAccount = accounts.find((entry) => entry.adapter === "google-workspace")!;
    const reconnected = await service.runtime.start({
      adapter: "google-workspace",
      credentialRef: { source: "vault", provider: "player-one", id: googleAccount.connectionRef.id },
      options: { capabilities: ["email.send", "calendar"] },
      caller,
    });
    expect(reconnected).toMatchObject({
      clientKind: "brokered",
      capabilities: ["email.send", "calendar"],
    });
    expect(String(reconnected.authorizationUrl)).toContain("https://connect.example.test/go/");
    await completeViaConfirmPage(handler, String(reconnected.connectionId));

    const afterAccounts = await service.runtime.list();
    expect(afterAccounts.filter((entry) => entry.adapter === "google-workspace")).toHaveLength(1);
    assertNoSecretsLeaked(logs);
  });
});
