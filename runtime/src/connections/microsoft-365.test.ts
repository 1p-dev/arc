import { describe, expect, it, vi } from "vitest";
import type { ConnectionClientRegistration } from "../plugins/types.js";
import { VaultAccessDeniedError, type VaultService } from "../vault/service.js";
import { BROKERED_CLIENT_TAG, serializeBrokeredConnectionBundle } from "./brokered/bundle.js";
import { ConnectionFailure } from "./failures.js";
import { projectConnectionBrokerMaterial } from "./material-projector.js";
import {
  MICROSOFT_365_MAIL_SCOPES,
  parseMicrosoft365OAuthBundle,
  serializeMicrosoft365OAuthBundle,
} from "./microsoft-365-oauth.js";
import {
  MICROSOFT_365_CONNECTION_MANIFEST,
  createMicrosoft365ConnectionAdapter,
  parseMicrosoft365ClientMaterial,
} from "./microsoft-365.js";
import { connectionOwnerAgentId } from "./owner-agent.js";
import { createConnectionService } from "./service.js";
import type { ConnectionOAuthIntentStore } from "./store.js";
import type { ConnectionDelivery, ConnectionOAuthIntent } from "./types.js";

const CALLBACK = "https://tenant.example.test/oauth/microsoft-365/callback";
const TENANT = "11111111-2222-3333-4444-555555555555";
const STATE = "b".repeat(43);
const CALLER = { agentId: "main", projectId: "project-1", sessionKey: "agent:main:test-chat" };

function intentStore() {
  const intents = new Map<string, ConnectionOAuthIntent>();
  return {
    prune: vi.fn(),
    create: vi.fn((intent: ConnectionOAuthIntent) => intents.set(intent.id, intent)),
    get: vi.fn((_adapter: string, id: string) => intents.get(id)),
    claim: vi.fn((_adapter: string, id: string, now: number, leaseMs: number) => {
      const intent = intents.get(id);
      if (!intent || (intent.status !== "pending" && intent.status !== "processing")) {
        return undefined;
      }
      const processing = { ...intent, status: "processing" as const, processingUntil: now + leaseMs, updatedAt: now };
      intents.set(id, processing);
      return processing;
    }),
    finish: vi.fn(
      (
        intent: ConnectionOAuthIntent,
        input: { status: "complete" | "failed" | "expired"; now: number; accountHint?: string; errorCode?: string },
      ) => {
        const finished = {
          ...intent,
          status: input.status,
          accountHint: input.accountHint,
          errorCode: input.errorCode,
          updatedAt: input.now,
          completedAt: input.now,
        };
        intents.set(intent.id, finished);
        return finished;
      },
    ),
  };
}

function capturedSecretItem() {
  return {
    id: "m365-client-1",
    projectId: "project-1",
    accessMode: "owner-managed",
    creator: { principalType: "operator" },
    status: "active",
    currentVersion: 1,
    materialFingerprint: "fixture",
    policyEpoch: 1,
    createdAt: 1,
    updatedAt: 1,
    metadata: {
      kind: "credential-bundle",
      exposure: "secure-only",
      title: "Microsoft 365 app registration secret",
      tags: ["microsoft-365", "oauth-client", "user-prompt", "user-supplied"],
      aliases: [],
      provenance: { sourceType: "user-prompt", sourceId: "prompt-1" },
    },
  } as any;
}

/** An in-memory Vault holding one item, faithful to the calls the adapter makes. */
function vault(initialMaterial: Buffer) {
  let item = capturedSecretItem();
  let material = Buffer.from(initialMaterial);
  const grants: Array<Record<string, unknown>> = [];
  const service = {
    checkItemAccess: vi.fn(async () => ({
      allowed: true,
      item: {
        id: item.id,
        projectId: item.projectId,
        status: item.status,
        kind: item.metadata.kind,
        tags: item.metadata.tags,
        provenance: item.metadata.provenance,
        currentVersion: item.currentVersion,
      },
    })),
    getManagedItem: vi.fn(async () => item),
    grantItem: vi.fn(async (_context: unknown, input: Record<string, unknown>) => {
      const grant = { id: `grant-${grants.length + 1}`, effect: "allow", ...input };
      grants.push(grant);
      return grant;
    }),
    revokeGrant: vi.fn(async (_context: unknown, grantId: string) => {
      const grant = grants.find((candidate) => candidate.id === grantId);
      if (grant) {
        grant.revokedAt = Date.now();
      }
    }),
    listItemGrants: vi.fn(async () => grants.filter((grant) => grant.revokedAt === undefined)),
    resolveForIntegration: vi.fn(async () => Buffer.from(material)),
    replaceItem: vi.fn(async (_context: unknown, _itemId: string, input: { metadata: any; material: Buffer }) => {
      material.fill(0);
      material = Buffer.from(input.material);
      item = { ...item, currentVersion: item.currentVersion + 1, metadata: input.metadata };
      return item;
    }),
  };
  return {
    service,
    grants,
    get item() {
      return item;
    },
    get material() {
      return material;
    },
  };
}

function tokenResponse(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function idToken(email: string): string {
  const segment = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${segment({ alg: "none" })}.${segment({ preferred_username: email })}.sig`;
}

function adapterWith(input: {
  vault: ReturnType<typeof vault>;
  fetch: ReturnType<typeof vi.fn>;
  deliver?: ReturnType<typeof vi.fn>;
  now?: () => number;
}) {
  const store = intentStore();
  const deliver = input.deliver ?? vi.fn(async () => ({ status: "queued" as const, deliveryId: "delivery-1" }));
  const logger = { warn: vi.fn() };
  const adapter = createMicrosoft365ConnectionAdapter({
    microsoft365CallbackUrl: CALLBACK,
    deliver: deliver as any,
    fetch: input.fetch as unknown as typeof globalThis.fetch,
    now: input.now ?? (() => 1_000),
    stateToken: () => STATE,
    store: store as any,
    service: input.vault.service as any,
    logger,
  });
  return { adapter, store, deliver, logger };
}

describe("Microsoft 365 connection adapter", () => {
  it("is in the generic catalogue beside Google Workspace with staged setup forms", async () => {
    const service = createConnectionService({
      callbackUrl: "https://tenant.example.test/connections/google-workspace/callback",
      microsoft365CallbackUrl: CALLBACK,
      deliver: vi.fn(),
      store: {} as any,
      service: {} as any,
    });
    const catalogue = await service.runtime.catalogue();
    expect(catalogue.map((manifest) => manifest.id)).toEqual([
      "box",
      "custom-oauth",
      "dropbox",
      "google-workspace",
      "microsoft-365",
      "onedrive",
    ]);
    const manifest = catalogue.find((entry) => entry.id === "microsoft-365")!;
    expect(manifest.auth).toEqual({ kind: "oauth2", bringYourOwnClient: true });
    expect(manifest.setup.steps.map((step) => step.stage)).toEqual(["options", "credentials"]);
    expect(manifest.setup.steps[0].form.fields.map((field) => field.id)).toEqual(["clientId", "tenant"]);
    expect(manifest.setup.steps[1].form.fields[0]).toMatchObject({
      type: "secret",
      id: "credentialRef",
      persist: { kind: "credential-bundle", tags: ["microsoft-365", "oauth-client"] },
    });
    expect(manifest.capabilities.map((capability) => capability.id)).toEqual(["mail"]);
  });

  it("states the tenant-specific requirements an operator configures in Entra", async () => {
    const { adapter } = adapterWith({ vault: vault(Buffer.from("secret")), fetch: vi.fn() });
    await expect(adapter.requirements({ tenant: "contoso.onmicrosoft.com", clientId: "app-1" })).resolves.toMatchObject(
      {
        tenant: "contoso.onmicrosoft.com",
        clientId: "app-1",
        callbackUrl: CALLBACK,
        scopes: ["openid", "email", "offline_access", ...MICROSOFT_365_MAIL_SCOPES],
        permissions: expect.arrayContaining([
          "Office 365 Exchange Online: IMAP.AccessAsUser.All",
          "Office 365 Exchange Online: SMTP.Send",
        ]),
        platform: "Web",
      },
    );
    await expect(adapter.requirements({ tenant: "not valid!" })).rejects.toThrow("Microsoft 365 tenant must be");
  });

  it("starts from a captured client secret, builds the tenant authorisation URL and keeps the secret out of the intent", async () => {
    const store = vault(Buffer.from("  app-client-secret\n"));
    const { adapter, store: intents } = adapterWith({ vault: store, fetch: vi.fn() });
    const started = await adapter.start({
      credentialRef: { source: "vault", provider: "player-one", id: "m365-client-1" },
      options: { clientId: "app-client-id", tenant: TENANT },
      caller: CALLER,
    });
    expect(started).toMatchObject({
      connectionId: STATE,
      callbackUrl: CALLBACK,
      tenant: TENANT,
      clientId: "app-client-id",
      expiresAt: 1_000 + 15 * 60_000,
    });
    const url = new URL(started.authorizationUrl as string);
    expect(url.origin + url.pathname).toBe(`https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/authorize`);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: "app-client-id",
      redirect_uri: CALLBACK,
      response_type: "code",
      response_mode: "query",
      scope: `openid email offline_access ${MICROSOFT_365_MAIL_SCOPES.join(" ")}`,
      prompt: "select_account",
      state: STATE,
    });
    const intent = intents.create.mock.calls[0][0];
    expect(intent.options).toEqual({ tenant: TENANT, clientId: "app-client-id" });
    expect(JSON.stringify(intent)).not.toContain("app-client-secret");
    // The setup grant is temporary and scoped to the setup consumer.
    expect(store.grants[0]).toMatchObject({ principalType: "integration", principalId: "microsoft-365-setup" });
  });

  it("refuses to start without a client ID and without secure capture provenance", async () => {
    const store = vault(Buffer.from("app-client-secret"));
    const { adapter } = adapterWith({ vault: store, fetch: vi.fn() });
    await expect(
      adapter.start({
        credentialRef: { source: "vault", provider: "player-one", id: "m365-client-1" },
        options: {},
        caller: CALLER,
      }),
    ).rejects.toThrow("clientId is required");
    // The failed start released its setup grant.
    expect(store.grants[0]).toMatchObject({ revokedAt: expect.any(Number) });

    const untrusted = vault(Buffer.from("app-client-secret"));
    untrusted.item.metadata.tags = ["microsoft-365"];
    untrusted.item.metadata.provenance = undefined;
    const { adapter: strict } = adapterWith({ vault: untrusted, fetch: vi.fn() });
    await expect(
      strict.start({
        credentialRef: { source: "vault", provider: "player-one", id: "m365-client-1" },
        options: { clientId: "app-client-id" },
        caller: CALLER,
      }),
    ).rejects.toThrow("secure browser capture");
  });

  it("rejects bad options or a missing callback URL on own-app start before any Vault call", async () => {
    const store = vault(Buffer.from("app-client-secret"));
    const { adapter } = adapterWith({ vault: store, fetch: vi.fn() });

    await expect(
      adapter.start({
        credentialRef: { source: "vault", provider: "player-one", id: "m365-client-1" },
        options: { tenant: "not valid!" },
        caller: CALLER,
      }),
    ).rejects.toThrow("Microsoft 365 tenant must be");
    await expect(
      adapter.start({
        credentialRef: { source: "vault", provider: "player-one", id: "m365-client-1" },
        options: { clientId: "   " },
        caller: CALLER,
      }),
    ).rejects.toThrow("clientId must be");

    const noCallback = createMicrosoft365ConnectionAdapter({
      env: {},
      deliver: vi.fn() as unknown as ConnectionDelivery,
      store: intentStore() as unknown as ConnectionOAuthIntentStore,
      service: store.service as unknown as VaultService,
    });
    await expect(
      noCallback.start({
        credentialRef: { source: "vault", provider: "player-one", id: "m365-client-1" },
        options: { clientId: "app-client-id" },
        caller: CALLER,
      }),
    ).rejects.toThrow(/https|callback|public/iu);

    expect(store.service.checkItemAccess).not.toHaveBeenCalled();
    expect(store.service.getManagedItem).not.toHaveBeenCalled();
    expect(store.service.grantItem).not.toHaveBeenCalled();
    expect(store.service.resolveForIntegration).not.toHaveBeenCalled();
  });

  it("completes the callback: exchanges the code, stores the bundle, grants the runtime and tells the chat", async () => {
    const store = vault(Buffer.from("app-client-secret"));
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe(`https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`);
      const body = Object.fromEntries(new URLSearchParams(typeof init.body === "string" ? init.body : ""));
      expect(body).toMatchObject({
        grant_type: "authorization_code",
        code: "one-use-code",
        redirect_uri: CALLBACK,
        client_id: "app-client-id",
        client_secret: "app-client-secret", // secret-scan-ok: fixture
      });
      return tokenResponse({
        token_type: "Bearer",
        expires_in: 3599,
        access_token: "access-1", // secret-scan-ok: fixture
        refresh_token: "refresh-1", // secret-scan-ok: fixture
        scope: MICROSOFT_365_MAIL_SCOPES.join(" "),
        id_token: idToken("ian@example.com"),
      });
    });
    const { adapter, deliver } = adapterWith({ vault: store, fetch });
    await adapter.start({
      credentialRef: { source: "vault", provider: "player-one", id: "m365-client-1" },
      options: { clientId: "app-client-id", tenant: TENANT },
      caller: CALLER,
    });

    const result = await adapter.oauthCallback({ state: STATE, code: "one-use-code" });
    expect(result.statusCode).toBe(200);
    expect(result.html).toContain("Microsoft 365 mailbox connected");
    expect(result.html).not.toContain("access-1");

    expect(parseMicrosoft365OAuthBundle(store.material)).toEqual({
      version: 1,
      provider: "microsoft-365",
      tenant: TENANT,
      clientId: "app-client-id",
      clientSecret: "app-client-secret", // secret-scan-ok: fixture
      refreshToken: "refresh-1", // secret-scan-ok: fixture
      scopes: [...MICROSOFT_365_MAIL_SCOPES].toSorted(),
      accountEmail: "ian@example.com",
    });
    expect(store.item.metadata).toMatchObject({
      kind: "oauth-bundle",
      title: "Microsoft 365 mailbox (ian@example.com)",
      provenance: expect.objectContaining({ provider: "microsoft-365", accountHint: "ian@example.com" }),
    });
    expect(store.grants).toEqual([
      expect.objectContaining({ principalId: "microsoft-365-setup", revokedAt: expect.any(Number) }),
      expect.objectContaining({ principalId: "microsoft-365", principalType: "integration", actions: ["use"] }),
    ]);
    // The runtime grant is permanent: no expiry, and not revoked with the setup grant.
    expect(store.grants[1]).not.toHaveProperty("expiresAt");
    expect(store.grants[1]).not.toHaveProperty("revokedAt");
    expect(deliver).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: CALLER.sessionKey,
        idempotencyKey: `microsoft-365:${STATE}:connected`,
        input: expect.objectContaining({
          type: "connection-status",
          text: "Microsoft 365 mailbox connected as ian@example.com",
          data: expect.objectContaining({
            status: "connected",
            accountEmail: "ian@example.com",
            connectionRef: {
              source: "connection",
              provider: "player-one",
              adapter: "microsoft-365",
              id: "m365-client-1",
            },
          }),
        }),
      }),
    );
    await expect(adapter.status({ connectionId: STATE, caller: CALLER })).resolves.toEqual({
      status: "complete",
      connectionId: STATE,
      connectionRef: { source: "connection", provider: "player-one", adapter: "microsoft-365", id: "m365-client-1" },
      accountEmail: "ian@example.com",
    });
    await expect(
      adapter.status({
        credentialRef: { source: "vault", provider: "player-one", id: "m365-client-1" },
        caller: CALLER,
      }),
    ).resolves.toMatchObject({ status: "connected", accountEmail: "ian@example.com" });
  });

  it("fails the callback when Microsoft grants no mailbox scope, and leaves the captured secret in place", async () => {
    const store = vault(Buffer.from("app-client-secret"));
    const fetch = vi.fn(async () =>
      tokenResponse({
        token_type: "Bearer",
        expires_in: 3599,
        access_token: "access-1", // secret-scan-ok: fixture
        refresh_token: "refresh-1", // secret-scan-ok: fixture
        scope: MICROSOFT_365_MAIL_SCOPES[0],
      }),
    );
    const { adapter, deliver, logger } = adapterWith({ vault: store, fetch });
    await adapter.start({
      credentialRef: { source: "vault", provider: "player-one", id: "m365-client-1" },
      options: { clientId: "app-client-id", tenant: TENANT },
      caller: CALLER,
    });
    const result = await adapter.oauthCallback({ state: STATE, code: "one-use-code" });
    expect(result.statusCode).toBe(200);
    expect(result.html).toContain("Connection not completed");
    expect(store.item.metadata.kind).toBe("credential-bundle");
    expect(store.material.toString("utf8")).toBe("app-client-secret");
    expect(logger.warn).toHaveBeenCalledWith("[connections:microsoft-365] OAuth callback failed: missing_scopes");
    expect(deliver).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          data: expect.objectContaining({ status: "failed", errorCode: "missing_scopes" }),
        }),
      }),
    );
    await expect(adapter.status({ connectionId: STATE, caller: CALLER })).resolves.toMatchObject({
      status: "failed",
      errorCode: "missing_scopes",
    });
  });

  it("records a refusal at Microsoft as a failed intent without calling the token endpoint", async () => {
    const store = vault(Buffer.from("app-client-secret"));
    const fetch = vi.fn();
    const { adapter } = adapterWith({ vault: store, fetch });
    await adapter.start({
      credentialRef: { source: "vault", provider: "player-one", id: "m365-client-1" },
      options: { clientId: "app-client-id" },
      caller: CALLER,
    });
    const result = await adapter.oauthCallback({ state: STATE, error: "access_denied" });
    expect(result.html).toContain("Microsoft 365 access was not granted");
    expect(fetch).not.toHaveBeenCalled();
    await expect(adapter.oauthCallback({ state: "not-a-state" })).resolves.toMatchObject({ statusCode: 400 });
    await expect(adapter.oauthCallback({ state: "c".repeat(43) })).resolves.toMatchObject({ statusCode: 404 });
  });

  it("hands the email channel a fresh access token through the runtime and stores the rotated refresh token", async () => {
    const store = vault(
      serializeMicrosoft365OAuthBundle({
        tenant: TENANT,
        clientId: "app-client-id",
        clientSecret: "app-client-secret", // secret-scan-ok: fixture
        refreshToken: "refresh-1", // secret-scan-ok: fixture
        scopes: [...MICROSOFT_365_MAIL_SCOPES],
        accountEmail: "ian@example.com",
      }),
    );
    store.item.metadata = {
      kind: "oauth-bundle",
      title: "Microsoft 365 mailbox",
      tags: ["microsoft-365", "oauth"],
      aliases: [],
      provenance: { provider: "microsoft-365", accountHint: "ian@example.com" },
    };
    const fetch = vi.fn(async (_url: string, init: RequestInit) => {
      const body = Object.fromEntries(new URLSearchParams(typeof init.body === "string" ? init.body : ""));
      expect(body).toMatchObject({ grant_type: "refresh_token", refresh_token: "refresh-1" }); // secret-scan-ok: fixture
      return tokenResponse({
        token_type: "Bearer",
        expires_in: 3600,
        access_token: "access-2", // secret-scan-ok: fixture
        refresh_token: "refresh-2", // secret-scan-ok: fixture
        scope: MICROSOFT_365_MAIL_SCOPES.join(" "),
      });
    });
    const service = createConnectionService({
      callbackUrl: "https://tenant.example.test/connections/google-workspace/callback",
      microsoft365CallbackUrl: CALLBACK,
      deliver: vi.fn(),
      fetch: fetch as unknown as typeof globalThis.fetch,
      now: () => 5_000,
      store: intentStore() as any,
      service: store.service as any,
    });
    const connectionRef = {
      source: "connection" as const,
      provider: "player-one" as const,
      adapter: "microsoft-365",
      id: "m365-client-1",
    };

    await expect(service.runtime.mailboxAccessToken({ connectionRef })).resolves.toEqual({
      accessToken: "access-2",
      expiresAt: 5_000 + 3_600_000,
      accountEmail: "ian@example.com",
    });
    // The rotated refresh token went back to the same item, metadata intact.
    expect(store.item.currentVersion).toBe(2);
    expect(parseMicrosoft365OAuthBundle(store.material).refreshToken).toBe("refresh-2");
    expect(store.item.metadata.title).toBe("Microsoft 365 mailbox");
    expect(store.service.resolveForIntegration).toHaveBeenCalledWith(
      expect.objectContaining({ principalType: "integration", principalId: "microsoft-365", projectId: "project-1" }),
      "m365-client-1",
    );

    // Cached: the second call neither refreshes nor writes.
    await expect(service.runtime.mailboxAccessToken({ connectionRef })).resolves.toMatchObject({
      accessToken: "access-2",
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(store.item.currentVersion).toBe(2);

    // Microsoft 365 has no HTTPS Graph send path yet, so purpose "send" must be refused rather
    // than answered with the Outlook IMAP/SMTP token.
    await expect(service.runtime.mailboxAccessToken({ connectionRef, purpose: "send" })).rejects.toMatchObject({
      name: "ConnectionFailure",
      code: "missing_capability",
    });
    expect(fetch).toHaveBeenCalledTimes(1);

    await expect(
      service.runtime.mailboxAccessToken({ connectionRef: { ...connectionRef, adapter: "google-workspace" } }),
    ).rejects.toThrow("Google Workspace connection needs to be reconnected");
    // Google gives mailbox tokens too now, for its inbox option: a Microsoft item named as a Google
    // connection is refused as no Google connection, never handed over.
  });

  it("refuses a mailbox token for an item that is not a connected mailbox", async () => {
    const store = vault(Buffer.from("app-client-secret"));
    const { adapter } = adapterWith({ vault: store, fetch: vi.fn() });
    await expect(adapter.mailboxAccessToken({ connectionId: "m365-client-1" })).rejects.toThrow(
      "Microsoft 365 connection needs to be reconnected",
    );
  });

  it("disconnects locally, keeping the client for a later reconnect, and says revocation is Entra's job", async () => {
    const store = vault(
      serializeMicrosoft365OAuthBundle({
        tenant: TENANT,
        clientId: "app-client-id",
        clientSecret: "app-client-secret", // secret-scan-ok: fixture
        refreshToken: "refresh-1", // secret-scan-ok: fixture
        scopes: [...MICROSOFT_365_MAIL_SCOPES],
      }),
    );
    store.item.metadata = {
      kind: "oauth-bundle",
      title: "Microsoft 365 mailbox",
      tags: ["microsoft-365", "oauth", "email"],
      aliases: [],
      provenance: { provider: "microsoft-365", consumers: ["microsoft-365"] },
    };
    await store.service.grantItem(
      {},
      { itemId: "m365-client-1", principalType: "integration", principalId: "microsoft-365", actions: ["use"] },
    );
    const { adapter } = adapterWith({ vault: store, fetch: vi.fn() });
    await expect(
      adapter.disconnect({
        credentialRef: { source: "vault", provider: "player-one", id: "m365-client-1" },
        caller: CALLER,
      }),
    ).resolves.toEqual({
      status: "disconnected",
      credentialRef: { source: "vault", provider: "player-one", id: "m365-client-1" },
      remoteRevocation: "unsupported",
    });
    expect(store.item.metadata).toMatchObject({ kind: "credential-bundle", tags: ["microsoft-365"] });
    expect(JSON.parse(store.material.toString("utf8"))).toEqual({
      tenant: TENANT,
      clientId: "app-client-id",
      clientSecret: "app-client-secret", // secret-scan-ok: fixture
    });
    expect(store.grants.every((grant) => grant.revokedAt !== undefined)).toBe(true);

    // The retained client reconnects without re-entering the ID or tenant.
    const client = parseMicrosoft365ClientMaterial({
      source: "captured-secret",
      material: store.material,
      options: { tenant: "common" },
    });
    expect(client).toEqual({ tenant: TENANT, clientId: "app-client-id", clientSecret: "app-client-secret" }); // secret-scan-ok: fixture
    // Explicit options still win.
    expect(
      parseMicrosoft365ClientMaterial({
        source: "captured-secret",
        material: store.material,
        options: { tenant: "organizations", clientId: "other" },
      }),
    ).toMatchObject({ tenant: "organizations", clientId: "other" });
  });

  it("is never projected as Vault broker material, whatever the consumer", async () => {
    const material = serializeMicrosoft365OAuthBundle({
      tenant: "common",
      clientId: "app-client-id",
      clientSecret: "app-client-secret", // secret-scan-ok: fixture
      refreshToken: "refresh-1", // secret-scan-ok: fixture
      scopes: [...MICROSOFT_365_MAIL_SCOPES],
    });
    for (const consumer of ["microsoft-365", "google-workspace", "another-consumer"]) {
      await expect(
        projectConnectionBrokerMaterial({
          material,
          binding: { consumer, policy: { protocol: "http" } } as any,
          session: { consumer } as any,
          context: { consumer } as any,
        }),
      ).rejects.toThrow("not projected through the Vault broker");
    }
    expect(MICROSOFT_365_CONNECTION_MANIFEST.capabilities[0].access).toEqual(["readwrite"]);
  });

  describe("own-app vs brokered connections use and request", () => {
    const OWN_APP_REFUSAL_MESSAGE =
      "Microsoft 365 mailbox connections are used by the email channel and are not projected through the Vault broker";
    const M365_REF = {
      source: "connection" as const,
      provider: "player-one" as const,
      adapter: "microsoft-365",
      id: "m365-client-1",
    };

    function connectedM365Service(input: {
      brokered?: boolean;
      brokeredCapabilities?: Array<"email.send">;
      registerBrokeredClient?: boolean;
      alreadyGranted?: boolean;
    }) {
      const tags = input.brokered ? ["microsoft-365", BROKERED_CLIENT_TAG] : ["microsoft-365", "oauth", "email"];
      const material = input.brokered
        ? serializeBrokeredConnectionBundle({
            provider: "microsoft-365",
            clientId: "test-connect",
            connection: "v1.eyJpIjoiaW5zdCJ9.aXZpdml2.Y3RjdGN0",
            scopes: input.brokeredCapabilities?.includes("email.send") ? ["Mail.Send", "User.Read"] : ["User.Read"],
            capabilities: input.brokeredCapabilities ?? [],
            accountEmail: "ian@example.test", // pii-ok: reserved test domain
          })
        : serializeMicrosoft365OAuthBundle({
            tenant: TENANT,
            clientId: "app-client-id",
            clientSecret: "app-client-secret", // secret-scan-ok: fixture
            refreshToken: "refresh-1", // secret-scan-ok: fixture
            scopes: [...MICROSOFT_365_MAIL_SCOPES],
            accountEmail: "ian@example.test", // pii-ok: reserved test domain
          });
      const storedItem = {
        id: "m365-client-1",
        projectId: "project-1",
        status: "active",
        currentVersion: 1,
        metadata: {
          kind: "oauth-bundle",
          tags,
          provenance: { provider: "microsoft-365", accountHint: "ian@example.test" }, // pii-ok: reserved test domain
        },
      };
      const itemView = {
        id: storedItem.id,
        projectId: storedItem.projectId,
        status: storedItem.status,
        kind: storedItem.metadata.kind,
        tags: storedItem.metadata.tags,
        currentVersion: storedItem.currentVersion,
        provenance: storedItem.metadata.provenance,
      };
      let granted = input.alreadyGranted === true;
      const grantItem = vi.fn(async () => {
        granted = true;
        return { id: "grant-1" };
      });
      const checkItemAccess = vi.fn(async () => {
        if (!granted) {
          throw new VaultAccessDeniedError();
        }
        return { allowed: true as const, item: itemView };
      });
      const getManagedItem = vi.fn(async () => storedItem);
      const resolveForIntegration = vi.fn(async () => Buffer.from(material));
      const requestUse = vi.fn(async () => ({ status: "already-granted" as const, binding: { id: "binding-m365" } }));
      const fetch = vi.fn<typeof globalThis.fetch>(
        async () => new Response(JSON.stringify({ ok: true }), { status: 202 }),
      );
      const connectionClients: readonly ConnectionClientRegistration[] =
        (input.registerBrokeredClient ?? Boolean(input.brokered))
          ? [
              {
                id: "test-connect",
                adapters: ["microsoft-365"],
                capabilities: { "microsoft-365": ["email.send"] },
                mayOffer: () => ({ offer: true }),
                start: async () => ({ authorizationUrl: "https://connect.example.test/go/1", expiresAt: 60_000 }),
                collect: async () => {
                  throw new Error("not used");
                },
                accessToken: async () => ({
                  accessToken: "graph-access-token", // secret-scan-ok: fixture
                  expiresAt: 10_000_000,
                }),
                revoke: async () => undefined,
              },
            ]
          : [];
      const service = createConnectionService({
        callbackUrl: "https://tenant.example.test/connections/google-workspace/callback",
        microsoft365CallbackUrl: CALLBACK,
        deliver: vi.fn(),
        fetch: fetch as unknown as typeof globalThis.fetch,
        now: () => 5_000,
        store: intentStore() as unknown as ConnectionOAuthIntentStore,
        connectionClients,
        service: {
          checkItemAccess,
          getManagedItem,
          grantItem,
          resolveForIntegration,
          requestUse,
        } as unknown as VaultService,
      });
      return { service, grantItem, checkItemAccess, getManagedItem, resolveForIntegration, requestUse, fetch };
    }

    it("refuses own-app use and request for the owner without a grant, never calling grantItem or resolving material", async () => {
      const { service, grantItem, resolveForIntegration, requestUse, fetch } = connectedM365Service({
        brokered: false,
        alreadyGranted: false,
      });
      const ownerCaller = {
        agentId: connectionOwnerAgentId(),
        projectId: "project-1",
        sessionKey: "agent:main:test-chat",
      };

      const useError = await service.runtime
        .prepareUse({ connectionRef: M365_REF, capability: "mail", caller: ownerCaller })
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(useError).toBeInstanceOf(ConnectionFailure);
      expect(useError).toMatchObject({
        code: "missing_capability",
        adapter: "microsoft-365",
        message: OWN_APP_REFUSAL_MESSAGE,
      });

      const requestError = await service.runtime
        .request({
          connectionRef: M365_REF,
          capability: "mail",
          method: "POST",
          path: "/v1.0/me/sendMail",
          body: "{}",
          caller: ownerCaller,
        })
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(requestError).toBeInstanceOf(ConnectionFailure);
      expect(requestError).toMatchObject({
        code: "missing_capability",
        adapter: "microsoft-365",
        message: OWN_APP_REFUSAL_MESSAGE,
      });

      expect(grantItem).not.toHaveBeenCalled();
      expect(resolveForIntegration).not.toHaveBeenCalled();
      expect(requestUse).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    });

    it("refuses own-app use and request for an owner who already has a grant, without resolving material", async () => {
      const { service, grantItem, resolveForIntegration, requestUse, fetch } = connectedM365Service({
        brokered: false,
        alreadyGranted: true,
      });
      const ownerCaller = {
        agentId: connectionOwnerAgentId(),
        projectId: "project-1",
        sessionKey: "agent:main:test-chat",
      };

      await expect(
        service.runtime.prepareUse({ connectionRef: M365_REF, capability: "mail", caller: ownerCaller }),
      ).rejects.toMatchObject({
        name: "ConnectionFailure",
        code: "missing_capability",
        adapter: "microsoft-365",
        message: OWN_APP_REFUSAL_MESSAGE,
      });

      await expect(
        service.runtime.request({
          connectionRef: M365_REF,
          capability: "mail",
          method: "POST",
          path: "/v1.0/me/sendMail",
          body: "{}",
          caller: ownerCaller,
        }),
      ).rejects.toMatchObject({
        name: "ConnectionFailure",
        code: "missing_capability",
        adapter: "microsoft-365",
        message: OWN_APP_REFUSAL_MESSAGE,
      });

      expect(grantItem).not.toHaveBeenCalled();
      expect(resolveForIntegration).not.toHaveBeenCalled();
      expect(requestUse).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    });

    it("returns VaultAccessDeniedError for a cross-project or non-owner caller without leaking item metadata", async () => {
      const { service, grantItem, resolveForIntegration } = connectedM365Service({
        brokered: false,
        alreadyGranted: false,
      });
      const otherProjectOwner = {
        agentId: connectionOwnerAgentId(),
        projectId: "other-project",
        sessionKey: "agent:main:test-chat",
      };
      const nonOwnerWorker = {
        agentId: "worker",
        projectId: "project-1",
        sessionKey: "agent:worker:test-chat",
      };

      for (const caller of [otherProjectOwner, nonOwnerWorker]) {
        await expect(
          service.runtime.prepareUse({ connectionRef: M365_REF, capability: "mail", caller }),
        ).rejects.toBeInstanceOf(VaultAccessDeniedError);
        await expect(
          service.runtime.request({
            connectionRef: M365_REF,
            capability: "mail",
            method: "POST",
            path: "/v1.0/me/sendMail",
            body: "{}",
            caller,
          }),
        ).rejects.toBeInstanceOf(VaultAccessDeniedError);
      }
      expect(grantItem).not.toHaveBeenCalled();
      expect(resolveForIntegration).not.toHaveBeenCalled();
    });

    it("keeps the brokered mail path unchanged, enforcing email.send and Graph send policy", async () => {
      const ownerCaller = {
        agentId: connectionOwnerAgentId(),
        projectId: "project-1",
        sessionKey: "agent:main:test-chat",
      };

      const withoutSend = connectedM365Service({
        brokered: true,
        brokeredCapabilities: [],
        alreadyGranted: false,
      });
      await expect(
        withoutSend.service.runtime.prepareUse({ connectionRef: M365_REF, capability: "mail", caller: ownerCaller }),
      ).rejects.toMatchObject({
        name: "ConnectionFailure",
        code: "missing_capability",
        adapter: "microsoft-365",
        message: "Outlook mail send was not granted to this Microsoft 365 connection.",
      });
      await expect(
        withoutSend.service.runtime.request({
          connectionRef: M365_REF,
          capability: "mail",
          method: "POST",
          path: "/v1.0/me/sendMail",
          body: "{}",
          caller: ownerCaller,
        }),
      ).rejects.toMatchObject({
        name: "ConnectionFailure",
        code: "missing_capability",
        adapter: "microsoft-365",
        message: "Outlook mail send was not granted to this Microsoft 365 connection.",
      });
      expect(withoutSend.resolveForIntegration).toHaveBeenCalled();

      const withSend = connectedM365Service({
        brokered: true,
        brokeredCapabilities: ["email.send"],
        alreadyGranted: false,
      });
      await expect(
        withSend.service.runtime.prepareUse({ connectionRef: M365_REF, capability: "mail", caller: ownerCaller }),
      ).resolves.toMatchObject({
        status: "ready",
        bindingId: "binding-m365",
        consumer: "microsoft-365",
      });
      expect(withSend.grantItem).toHaveBeenCalledTimes(1);
      expect(withSend.requestUse).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          policy: expect.objectContaining({
            host: "graph.microsoft.com",
            methods: ["POST"],
            pathPrefixes: ["/v1.0/me/sendMail"],
          }),
        }),
      );
      const response = await withSend.service.runtime.request({
        connectionRef: M365_REF,
        capability: "mail",
        method: "POST",
        path: "/v1.0/me/sendMail",
        body: "{}",
        caller: ownerCaller,
      });
      expect(response.status).toBe(202);
      expect(withSend.fetch).toHaveBeenCalledTimes(1);
      const [calledUrl, calledInit] = withSend.fetch.mock.calls[0];
      const calledHref =
        calledUrl instanceof URL ? calledUrl.href : typeof calledUrl === "string" ? calledUrl : calledUrl.url;
      expect(calledHref).toBe("https://graph.microsoft.com/v1.0/me/sendMail");
      expect(calledInit?.method).toBe("POST");
      expect(new Headers(calledInit?.headers).get("authorization")).toBe("Bearer graph-access-token"); // secret-scan-ok: fixture
    });

    it("refuses own-app mailboxAccessToken(purpose: send) before any Vault call when no brokered client is registered, and before secret resolution when one is", async () => {
      const noClient = connectedM365Service({ brokered: false, registerBrokeredClient: false });
      await expect(
        noClient.service.runtime.mailboxAccessToken({ connectionRef: M365_REF, purpose: "send" }),
      ).rejects.toMatchObject({
        name: "ConnectionFailure",
        code: "missing_capability",
        adapter: "microsoft-365",
        message: "Microsoft 365 connections do not support HTTPS API mail sending yet",
      });
      expect(noClient.getManagedItem).not.toHaveBeenCalled();
      expect(noClient.resolveForIntegration).not.toHaveBeenCalled();
      expect(noClient.grantItem).not.toHaveBeenCalled();
      expect(noClient.fetch).not.toHaveBeenCalled();

      const withClientOwnApp = connectedM365Service({ brokered: false, registerBrokeredClient: true });
      await expect(
        withClientOwnApp.service.runtime.mailboxAccessToken({ connectionRef: M365_REF, purpose: "send" }),
      ).rejects.toMatchObject({
        name: "ConnectionFailure",
        code: "missing_capability",
        adapter: "microsoft-365",
        message: "Microsoft 365 connections do not support HTTPS API mail sending yet",
      });
      expect(withClientOwnApp.getManagedItem).toHaveBeenCalledTimes(1);
      expect(withClientOwnApp.resolveForIntegration).not.toHaveBeenCalled();
      expect(withClientOwnApp.grantItem).not.toHaveBeenCalled();
      expect(withClientOwnApp.fetch).not.toHaveBeenCalled();

      const brokered = connectedM365Service({
        brokered: true,
        brokeredCapabilities: ["email.send"],
        registerBrokeredClient: true,
      });
      await expect(
        brokered.service.runtime.mailboxAccessToken({ connectionRef: M365_REF, purpose: "send" }),
      ).resolves.toMatchObject({
        accessToken: "graph-access-token", // secret-scan-ok: fixture
        scopes: ["Mail.Send", "User.Read"],
      });
    });
  });
});
