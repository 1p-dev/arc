import { createHash } from "node:crypto";
import * as fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createConnectionsTool } from "../../agents/tools/connections-tool.js";
import type { PlayerOneConfig } from "../../config/config.js";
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
import { parseBrokeredConnectionBundle, serializeBrokeredConnectionBundle } from "./bundle.js";
import { brokeredIntentSourceId } from "./flow.js";

const SECRET_BLOB_INITIAL = "v1.meta-init.iv-init.SECRET_OPAQUE_BLOB_1";
const SECRET_BLOB_ROTATED = "v1.meta-rot.iv-rot.SECRET_OPAQUE_BLOB_2";
const SECRET_ACCESS_INITIAL = "SECRET_ACCESS_TOKEN_INITIAL_999"; // secret-scan-ok: test fixture
const SECRET_ACCESS_REFRESHED = "SECRET_ACCESS_TOKEN_REFRESHED_888"; // secret-scan-ok: test fixture
const SECRET_HANDLE = "SECRET_PICKUP_HANDLE_1234567890abcdef"; // secret-scan-ok: test fixture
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

function registerClientInPluginRegistry(client: ConnectionClientRegistration) {
  const { registry, createApi } = createPluginRegistry({
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    runtime: {} as PluginRuntime,
    suppressGlobalCommands: true,
  });
  const api = createApi(makeOperatorRecord(), { config: {} as PlayerOneConfig });
  api.registerConnectionClient(client);
  expect(registry.diagnostics).toEqual([]);
  setActivePluginRegistry(registry);
  return registry;
}

async function invokeHttp(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<boolean>,
  url: string,
  method = "GET",
): Promise<{ handled: boolean; statusCode: number; headers: Record<string, string>; body: string }> {
  const headers: Record<string, string> = {};
  let body = "";
  const res = {
    statusCode: 200,
    setHeader(name: string, value: string) {
      headers[name.toLowerCase()] = String(value);
    },
    end(chunk?: string) {
      if (chunk) {
        body += chunk;
      }
    },
  } as unknown as ServerResponse;
  const req = { url, method } as IncomingMessage;
  const handled = await handler(req, res);
  return { handled, statusCode: res.statusCode, headers, body };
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
    const handler = createConnectionOAuthHttpHandler({ service, logger: { warn: (msg) => logs.push(msg) } });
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
        authorizationUrl: `https://provider.example.test/authorize?req=${intentId.slice(0, 8)}`,
        expiresAt: Date.now() + 600_000,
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

  it("runs full Google flow: start, callback redirect, collect, store, refresh with rotation, send token, request, prepareUse, and fail-safe disconnect", async () => {
    let capturedChallenge = "";
    let capturedVerifier = "";
    const client = makeFakeClient({
      start: vi.fn(async (input) => {
        capturedChallenge = input.pkceChallenge;
        expect(input.returnHost).toBe("tenant.example.test");
        expect(input.intentId).toMatch(/^[A-Za-z0-9_-]{32,128}$/);
        expect(input.capabilities).toEqual(["email.send", "calendar", "drive.picked"]);
        return { authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?x=1", expiresAt: Date.now() + 600_000 };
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

    const { service, handler } = makeService({ fetch: fakeFetch });
    const caller = { sessionKey: "agent:main:chat-1", agentId: "main", projectId: "proj-1" };

    // 1. Start without credentialRef
    const started = await service.runtime.start({ adapter: "google-workspace", options: {}, caller });
    expect(started).toMatchObject({
      clientKind: "brokered",
      authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?x=1",
    });
    const intentId = String(started.connectionId);
    assertNoSecretsLeaked(started);

    // 2. Callback redirects immediately to clean result URL with no-store & no-referrer
    const cb = await invokeHttp(
      handler,
      `/oauth/brokered/callback?intent=${encodeURIComponent(intentId)}&handle=${encodeURIComponent(SECRET_HANDLE)}`,
    );
    expect(cb.handled).toBe(true);
    expect(cb.statusCode).toBe(303);
    expect(cb.headers.location).toBe("/oauth/brokered/result?status=connected&adapter=google-workspace");
    expect(cb.headers["cache-control"]).toBe("no-store");
    expect(cb.headers["referrer-policy"]).toBe("no-referrer");
    assertNoSecretsLeaked(cb, [capturedVerifier, intentId]);

    // Clean result page renders HTML with no-store & no-referrer
    const resultPage = await invokeHttp(handler, cb.headers.location);
    expect(resultPage.statusCode).toBe(200);
    expect(resultPage.headers["cache-control"]).toBe("no-store");
    expect(resultPage.headers["referrer-policy"]).toBe("no-referrer");
    expect(resultPage.body).toContain("Google Workspace connected");

    // 3. connection-status system entry delivered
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

    // Rotated blob was written back to Vault!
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

    // 6. Step 1's send token: purpose "send" succeeds; purpose "mailbox" (and default) refuses!
    const sendTok = await service.runtime.mailboxAccessToken({
      connectionRef: acct.connectionRef,
      purpose: "send",
    });
    expect(sendTok.accessToken).toBe(SECRET_ACCESS_REFRESHED);
    expect(sendTok.accountEmail).toBe(TEST_EMAIL);

    await expect(
      service.runtime.mailboxAccessToken({ connectionRef: acct.connectionRef, purpose: "mailbox" }),
    ).rejects.toThrow(/needs to be reconnected/i);
    await expect(service.runtime.mailboxAccessToken({ connectionRef: acct.connectionRef })).rejects.toThrow(
      /needs to be reconnected/i,
    );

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
      session: { itemId: acct.connectionRef.id, itemVersion: 2, consumer: "google-workspace" } as unknown as VaultUseSession,
      context: { consumer: "google-workspace" } as unknown as VaultAuthorizationContext,
    });
    expect(projectedToken.toString("utf8")).toBe(SECRET_ACCESS_REFRESHED);

    await expect(
      projectConnectionBrokerMaterial({
        material: storedAfterRotate,
        binding: { id: "b-bad", itemId: acct.connectionRef.id, consumer: "other-consumer" } as unknown as VaultUseBinding,
        session: { itemId: acct.connectionRef.id, itemVersion: 2, consumer: "other-consumer" } as unknown as VaultUseSession,
        context: { consumer: "other-consumer" } as unknown as VaultAuthorizationContext,
      }),
    ).rejects.toThrow(/requires the Google Workspace consumer/);

    // 8. Disconnect fails safe when revoke throws (rate_limited): Vault item MUST remain intact!
    (client.revoke as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      Object.assign(new Error(`too many requests for ${SECRET_BLOB_ROTATED}`), { code: "rate_limited" }),
    );
    let disconnectErr: unknown;
    try {
      await service.runtime.disconnect({
        adapter: "google-workspace",
        credentialRef: { source: "vault", provider: "player-one", id: acct.connectionRef.id },
        caller,
      });
    } catch (err) {
      disconnectErr = err;
    }
    expect(disconnectErr).toBeInstanceOf(Error);
    expect((disconnectErr as Error).message).toMatch(/Could not finish disconnecting.*try again/i);
    assertNoSecretsLeaked((disconnectErr as Error).message, [capturedVerifier]);
    // Item is still connected in Vault!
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

  it("supports brokered Dropbox, OneDrive (cloudDriveAccessToken), and Microsoft 365 Outlook send", async () => {
    const client = makeFakeClient();
    registerClientInPluginRegistry(client);

    const { service, handler } = makeService();
    const caller = { sessionKey: CONNECTIONS_PAGE_SESSION, agentId: "main" };

    for (const adapter of ["dropbox", "onedrive", "microsoft-365"] as const) {
      const started = await service.runtime.start({ adapter, options: {}, caller });
      const cb = await invokeHttp(
        handler,
        `/oauth/brokered/callback?intent=${encodeURIComponent(String(started.connectionId))}&handle=${encodeURIComponent(SECRET_HANDLE)}`,
      );
      expect(cb.statusCode).toBe(303);
      expect(cb.headers.location).toBe(`/oauth/brokered/result?status=connected&adapter=${adapter}`);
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
    await expect(
      service.runtime.mailboxAccessToken({ connectionRef: m365Acct.connectionRef, purpose: "mailbox" }),
    ).rejects.toThrow(/needs to be reconnected/i);

    assertNoSecretsLeaked(logs);
  });

  it("recovers cleanly after a restart mid-collect once the Vault item is stored", async () => {
    let now = 10_000_000;
    const collect = vi.fn(async () => {
      throw Object.assign(new Error("handle already spent"), { code: "invalid_handle" });
    });
    const client = makeFakeClient({ collect });
    registerClientInPluginRegistry(client);

    const { service, store, handler } = makeService({ now: () => now });
    const caller = { sessionKey: "agent:main:chat-2", agentId: "main" };

    const started = await service.runtime.start({ adapter: "dropbox", options: {}, caller });
    const intentId = String(started.connectionId);

    // Simulate a crash right after Vault item creation while intent is still `processing`:
    const claimed = store.claim("dropbox", intentId, now, 60_000)!;
    expect(claimed.status).toBe("processing");
    const bundle = serializeBrokeredConnectionBundle({
      provider: "dropbox",
      clientId: "managed-oauth",
      connection: SECRET_BLOB_INITIAL,
      scopes: ["files.content.read"],
      capabilities: ["storage"],
      accountEmail: TEST_EMAIL,
    });
    const storedItem = await vault.createItem(
      {
        principalType: "operator",
        principalId: "connections",
        consumer: "connections",
        purpose: "simulate mid-collect store",
        operator: true,
      },
      {
        metadata: {
          title: "Dropbox account",
          kind: "oauth-bundle",
          tags: ["dropbox", "cloud-drive", "brokered-client"],
          aliases: [],
          provenance: {
            sourceType: "dropbox-brokered-oauth",
            sourceId: brokeredIntentSourceId("dropbox", intentId),
            provider: "dropbox",
            accountHint: TEST_EMAIL,
          },
        },
        material: bundle,
      },
    );

    // Advance past processing lease expiry and replay callback: recovers from Vault without calling collect!
    now += 65_000;
    const cb = await invokeHttp(
      handler,
      `/oauth/brokered/callback?intent=${encodeURIComponent(intentId)}&handle=${encodeURIComponent(SECRET_HANDLE)}`,
    );
    expect(cb.statusCode).toBe(303);
    expect(cb.headers.location).toBe("/oauth/brokered/result?status=connected&adapter=dropbox");
    expect(collect).not.toHaveBeenCalled();

    const status = await service.runtime.status({ adapter: "dropbox", connectionId: intentId, caller });
    expect(status).toMatchObject({
      status: "complete",
      accountEmail: TEST_EMAIL,
      connectionRef: { adapter: "dropbox", id: storedItem.id },
    });
    assertNoSecretsLeaked(logs);
  });

  it("handles unknown intents, replayed intents, and error callbacks with clean redirects and connection-status delivery", async () => {
    const client = makeFakeClient();
    registerClientInPluginRegistry(client);

    const { service, handler } = makeService();
    const caller = { sessionKey: "agent:main:chat-3", agentId: "main" };

    // Unknown intent
    const unknown = await invokeHttp(
      handler,
      `/oauth/brokered/callback?intent=${"x".repeat(43)}&handle=${SECRET_HANDLE}`,
    );
    expect(unknown.statusCode).toBe(303);
    expect(unknown.headers.location).toBe("/oauth/brokered/result?status=not_found");
    expect(unknown.headers["cache-control"]).toBe("no-store");
    expect(unknown.headers["referrer-policy"]).toBe("no-referrer");

    // Invalid intent
    const invalid = await invokeHttp(handler, "/oauth/brokered/callback?intent=short&handle=bad");
    expect(invalid.statusCode).toBe(303);
    expect(invalid.headers.location).toBe("/oauth/brokered/result?status=invalid");

    // Error callback completes intent as failed and delivers connection-status failure
    const started = await service.runtime.start({ adapter: "google-workspace", options: {}, caller });
    const intentId = String(started.connectionId);
    const denied = await invokeHttp(
      handler,
      `/oauth/brokered/callback?intent=${encodeURIComponent(intentId)}&error=access_denied`,
    );
    expect(denied.statusCode).toBe(303);
    expect(denied.headers.location).toBe("/oauth/brokered/result?status=denied&adapter=google-workspace");
    expect(deliveries).toContainEqual(
      expect.objectContaining({
        sessionKey: "agent:main:chat-3",
        input: expect.objectContaining({
          kind: "system",
          type: "connection-status",
          data: expect.objectContaining({
            adapter: "google-workspace",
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
    expect(replay.headers.location).toBe("/oauth/brokered/result?status=failed&adapter=google-workspace");
    expect(client.collect).not.toHaveBeenCalled();
    assertNoSecretsLeaked(logs);
  });

  it("honors mayOffer({ offer: false, reason }) on catalogue, Connect card, and start while keeping own-app unchanged", async () => {
    const reason = "Connect your own AI provider first to enable one-click Google sign-in.";
    const client = makeFakeClient({
      mayOffer: ({ adapter }) => (adapter === "google-workspace" ? { offer: false, reason } : { offer: true }),
    });
    registerClientInPluginRegistry(client);

    const { service } = makeService();
    const tool = createConnectionsTool(
      { agentId: "main", sessionKey: "agent:main:chat-4", senderIsOwner: true },
      { getRuntime: () => service.runtime, getProjectId: () => "proj-1", getEmailAccounts: () => [] },
    );

    // List tool produces Connect card with reason for google-workspace and one-click for dropbox
    const listResult = await tool.execute("call-1", { action: "list" });
    const listPayload = listResult.details as {
      notConnected: Array<{ adapter: string; brokered?: unknown; connectCard: { components: Array<{ text?: string }> } }>;
    };
    const googleEntry = listPayload.notConnected.find((e) => e.adapter === "google-workspace")!;
    expect(googleEntry.brokered).toEqual({ offered: false, reason });
    expect(googleEntry.connectCard.components.some((c) => c.text === reason)).toBe(true);

    const dropboxEntry = listPayload.notConnected.find((e) => e.adapter === "dropbox")!;
    expect(dropboxEntry.brokered).toMatchObject({ offered: true, clientId: "managed-oauth" });
    expect(
      dropboxEntry.connectCard.components.some(
        (c) => c.text === "Dropbox is not connected yet. Sign in in your browser: no app setup needed.",
      ),
    ).toBe(true);

    // Brokered start refused for google-workspace with reason
    await expect(
      service.runtime.start({
        adapter: "google-workspace",
        options: {},
        caller: { sessionKey: "agent:main:chat-4", agentId: "main", projectId: "proj-1" },
      }),
    ).rejects.toThrow(reason);

    // Own-app Dropbox still works unchanged!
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

    // Own-app Google send token accepts gmail.send scope on purpose: "send"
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
          new Response(JSON.stringify({ access_token: "own-send-tok", expires_in: 3600, token_type: "Bearer" }), { // secret-scan-ok: test fixture
            status: 200,
          }),
      ) as unknown as typeof globalThis.fetch,
    }).service;
    const ownSendTok = await ownGoogleService.runtime.mailboxAccessToken({
      connectionRef: { source: "connection", provider: "player-one", adapter: "google-workspace", id: ownGoogleItem.id },
      purpose: "send",
    });
    expect(ownSendTok.accessToken).toBe("own-send-tok");
    await expect(
      ownGoogleService.runtime.mailboxAccessToken({
        connectionRef: {
          source: "connection",
          provider: "player-one",
          adapter: "google-workspace",
          id: ownGoogleItem.id,
        },
        purpose: "mailbox",
      }),
    ).rejects.toThrow(/needs to be reconnected/);
  });
});
