import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getPlayerOneDb,
  closePlayerOneDb,
  setPlayerOneDbPathForTests,
} from "../../runtime/src/player-one-db/database.js";
import { ConnectionOAuthIntentStore } from "../../runtime/src/connections/store.js";
import {
  createGoogleWorkspaceConnectionAdapter,
  type GoogleWorkspaceConnectionAdapterDependencies,
} from "../../runtime/src/connections/google-workspace.js";
import { getGoogleWorkspaceConnectionRequirements } from "../../runtime/src/connections/google-workspace-config.js";
import {
  GOOGLE_WORKSPACE_BROKER_CONSUMER,
  parseGoogleWorkspaceOAuthBundle,
} from "../../runtime/src/connections/google-workspace-oauth.js";
import { StaticVaultKeyProvider } from "../../runtime/src/vault/key-provider.js";
import {
  closeVaultRuntimeForTests,
  getVaultService,
  setVaultRuntimeOptionsForTests,
} from "../../runtime/src/vault/runtime.js";
import { VaultAccessDeniedError } from "../../runtime/src/vault/service.js";

const CALLBACK_URL = "https://tenant.example.test/oauth/google-workspace/callback";
const PROJECT_ID = "project-current";
const HOME_PROJECT_ID = "project-home";
const SESSION_KEY = "agent:main:workspace-setup";

function operatorContext(projectId = PROJECT_ID) {
  return {
    principalType: "operator" as const,
    principalId: "workspace-connection-test",
    projectId,
    consumer: "workspace-connection-test",
    purpose: "test Google Workspace connection",
    operator: true,
  };
}

function runtimeContext(projectId = PROJECT_ID) {
  return {
    principalType: "integration" as const,
    principalId: GOOGLE_WORKSPACE_BROKER_CONSUMER,
    projectId,
    consumer: GOOGLE_WORKSPACE_BROKER_CONSUMER,
    purpose: "verify stored Google Workspace OAuth material",
  };
}

function caller(projectId = PROJECT_ID) {
  return {
    sessionKey: SESSION_KEY,
    agentId: "main",
    projectId,
    origin: { provider: "webchat", accountId: "owner", to: "chat-a" },
  };
}

function clientJson(redirectUris = [CALLBACK_URL]): Buffer {
  return Buffer.from(
    JSON.stringify({
      web: {
        client_id: "workspace-client.apps.googleusercontent.com", // secret-scan-ok
        client_secret: "workspace-client-secret", // secret-scan-ok
        auth_uri: "https://accounts.google.com/o/oauth2/auth",
        token_uri: "https://oauth2.googleapis.com/token",
        redirect_uris: redirectUris,
      },
    }),
    "utf8",
  );
}

describe("runtime-owned Google Workspace connection journey", () => {
  let root: string;
  let dbPath: string;
  let baseNow: number;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "player-one-google-workspace-connection-"));
    dbPath = path.join(root, "1p.db");
    baseNow = Date.now();
    setPlayerOneDbPathForTests(dbPath);
    setVaultRuntimeOptionsForTests({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-v1",
        keys: { "test-v1": Buffer.alloc(32, 9) },
        protection: "memory",
      }),
    });
  });

  afterEach(async () => {
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    closeVaultRuntimeForTests();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 10 });
  });

  function adapter(overrides: Partial<GoogleWorkspaceConnectionAdapterDependencies> = {}) {
    return createGoogleWorkspaceConnectionAdapter({
      store: new ConnectionOAuthIntentStore(getPlayerOneDb()),
      callbackUrl: CALLBACK_URL,
      deliver: async () => ({ deliveryId: "delivery-default", status: "queued" }),
      ...overrides,
    });
  }

  async function createCapturedClient(redirectUris = [CALLBACK_URL], projectId = PROJECT_ID) {
    const service = await getVaultService();
    const material = clientJson(redirectUris);
    try {
      const management = operatorContext(projectId);
      const item = await service.createItem(management, {
        metadata: {
          kind: "credential-bundle",
          title: "Google Workspace OAuth client",
          tags: ["user-prompt", "user-supplied", "google-workspace"],
          aliases: ["google-workspace-client"],
          provenance: {
            sourceType: "user-prompt",
            sourceId: `user-prompt:project:${projectId}:google-workspace-client`,
            sourceName: "google-workspace-client",
          },
        },
        material,
      });
      await service.grantItem(management, {
        itemId: item.id,
        principalType: "agent",
        principalId: "main",
        projectId,
        actions: ["discover", "use", "manage", "share", "delete"],
      });
      return { item, service };
    } finally {
      material.fill(0);
    }
  }

  it("returns the exact callback, APIs and least scopes for selected core services", () => {
    const requirements = getGoogleWorkspaceConnectionRequirements(
      { services: ["calendar", "drive"], access: "readonly" },
      { callbackUrl: CALLBACK_URL },
    );

    expect(requirements).toMatchObject({
      callbackUrl: CALLBACK_URL,
      access: "readonly",
      services: ["calendar", "drive"],
      apis: ["Google Calendar API", "Google Drive API"],
    });
    expect(requirements.scopes).toEqual([
      "openid",
      "https://www.googleapis.com/auth/calendar.readonly",
      "https://www.googleapis.com/auth/drive.readonly",
      "https://www.googleapis.com/auth/userinfo.email",
      "https://www.googleapis.com/auth/userinfo.profile",
    ]);
  });

  it("derives only an HTTPS callback from the tenant's configured public URL", () => {
    expect(
      getGoogleWorkspaceConnectionRequirements(
        { services: ["calendar"], access: "readonly" },
        { env: { PLAYER_ONE_PUBLIC_URL: "https://tenant.example.test/" } },
      ).callbackUrl,
    ).toBe(CALLBACK_URL);
    expect(() =>
      getGoogleWorkspaceConnectionRequirements(
        { services: ["calendar"], access: "readonly" },
        { env: { PLAYER_ONE_PUBLIC_URL: "http://tenant.example.test" } },
      ),
    ).toThrow("public gateway URL must be a valid HTTPS URL");
  });

  it("rejects a non-web client and a web client missing the exact tenant callback", async () => {
    const { item, service } = await createCapturedClient(["https://wrong.example.test/callback"]);
    const refusal = adapter({ service }).start({
      credentialRef: { source: "vault", provider: "player-one", id: item.id },
      options: { services: ["drive"], access: "readonly" },
      caller: caller(),
    });
    await expect(refusal).rejects.toThrow(`add ${CALLBACK_URL} as an authorised redirect URI`);
    // The refusal says what the client lists, how the nearest entry differs and
    // which capture it read, so a stale upload is visible, and no secret (#65).
    const message = await refusal.catch((error: unknown) => (error as Error).message);
    expect(message).toContain(`The client's authorised redirect URIs: "https://wrong.example.test/callback".`);
    expect(message).toContain(
      "differs in host (wrong.example.test instead of tenant.example.test), path (/callback instead of /oauth/google-workspace/callback).",
    );
    expect(message).toContain(
      `Player One read this client from Vault item ${item.id}, last saved ${new Date(item.updatedAt).toISOString()}.`,
    );
    expect(message).not.toContain("workspace-client-secret"); // secret-scan-ok
    // The setup grant is still revoked when the refusal is rethrown.
    const grants = await service.listItemGrants(operatorContext(), item.id);
    expect(grants.some((grant) => grant.principalId === "google-workspace-setup")).toBe(false);

    const installedMaterial = Buffer.from(
      JSON.stringify({
        installed: {
          client_id: "installed.apps.googleusercontent.com", // secret-scan-ok
          client_secret: "installed-secret", // secret-scan-ok
          redirect_uris: ["http://localhost"],
        },
      }),
      "utf8",
    );
    try {
      await service.replaceItem(operatorContext(), item.id, {
        metadata: item.metadata,
        material: installedMaterial,
      });
    } finally {
      installedMaterial.fill(0);
    }

    await expect(
      adapter({ service }).start({
        credentialRef: { source: "vault", provider: "player-one", id: item.id },
        options: { services: ["drive"], access: "readonly" },
        caller: caller(),
      }),
    ).rejects.toThrow("Google OAuth client must be a Web application client");
  });

  it("lets a Vault-authorised project connect and expand scopes in place while leaving disconnect owner-controlled", async () => {
    const { item, service } = await createCapturedClient([CALLBACK_URL], HOME_PROJECT_ID);
    await service.grantItem(operatorContext(HOME_PROJECT_ID), {
      itemId: item.id,
      principalType: "project",
      principalId: PROJECT_ID,
      projectId: PROJECT_ID,
      actions: ["discover", "use"],
    });
    const state = "cross-project-state-token-1234567890";
    const started = (await adapter({
      service,
      stateToken: () => state,
      now: () => baseNow,
    }).start({
      credentialRef: { source: "vault", provider: "player-one", id: item.id },
      options: { services: ["calendar"], access: "readwrite" },
      caller: caller(),
    })) as { scopes: string[] };

    let responseScopes = started.scopes;
    let responseRefreshToken = "cross-project-refresh-token"; // secret-scan-ok
    let includeRefreshToken = true;
    const fetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "https://oauth2.googleapis.com/token") {
        return new Response(
          JSON.stringify({
            access_token: "cross-project-access-token", // secret-scan-ok
            ...(includeRefreshToken ? { refresh_token: responseRefreshToken } : {}), // secret-scan-ok: generated test token
            expires_in: 3600,
            token_type: "Bearer",
            scope: responseScopes.join(" "),
          }),
          { status: 200 },
        );
      }
      if (url === "https://openidconnect.googleapis.com/v1/userinfo") {
        return new Response(
          JSON.stringify({ email: "shared-workspace@example.test", email_verified: true }), // pii-ok: reserved test domain
          { status: 200 },
        );
      }
      throw new Error(`unexpected URL: ${url}`);
    });
    const callbackAdapter = adapter({
      service,
      fetch: fetch as typeof globalThis.fetch,
      now: () => baseNow + 1_000,
    });

    await expect(
      callbackAdapter.oauthCallback({ state, code: "cross-project-code" }), // secret-scan-ok
    ).resolves.toMatchObject({ statusCode: 200 });
    const connected = await service.getManagedItem(operatorContext(HOME_PROJECT_ID), item.id);
    expect(connected).toMatchObject({
      projectId: HOME_PROJECT_ID,
      metadata: { kind: "oauth-bundle" },
    });
    await expect(
      callbackAdapter.status({
        credentialRef: { source: "vault", provider: "player-one", id: item.id },
        caller: caller(),
      }),
    ).resolves.toMatchObject({
      status: "connected",
      accountEmail: "shared-workspace@example.test", // pii-ok: reserved test domain
    });

    const failedExpansionState = "cross-project-expansion-failed-state-1234567890";
    const failedExpansionAdapter = adapter({
      service,
      fetch: fetch as typeof globalThis.fetch,
      stateToken: () => failedExpansionState,
      now: () => baseNow + 2_000,
    });
    const failedExpansion = (await failedExpansionAdapter.start({
      credentialRef: { source: "vault", provider: "player-one", id: item.id },
      options: { services: ["calendar", "drive", "gmail"], access: "readwrite" },
      caller: caller(),
    })) as { scopes: string[] };
    responseScopes = failedExpansion.scopes;
    includeRefreshToken = false;
    await expect(
      failedExpansionAdapter.oauthCallback({
        state: failedExpansionState,
        code: "failed-expansion-code", // secret-scan-ok
      }),
    ).resolves.toMatchObject({ statusCode: 200 });
    const preservedMaterial = await service.resolveForIntegration(
      runtimeContext(HOME_PROJECT_ID),
      item.id,
    );
    try {
      expect(parseGoogleWorkspaceOAuthBundle(preservedMaterial)).toMatchObject({
        refreshToken: "cross-project-refresh-token", // secret-scan-ok
        scopes: [...started.scopes].sort(),
      });
    } finally {
      preservedMaterial.fill(0);
    }

    const expansionState = "cross-project-expansion-success-state-1234567890";
    const expansionAdapter = adapter({
      service,
      fetch: fetch as typeof globalThis.fetch,
      stateToken: () => expansionState,
      now: () => baseNow + 3_000,
    });
    const expanded = (await expansionAdapter.start({
      credentialRef: { source: "vault", provider: "player-one", id: item.id },
      options: { services: ["calendar", "drive", "gmail"], access: "readwrite" },
      caller: caller(),
    })) as { authorizationUrl: string; scopes: string[] };
    expect(new URL(expanded.authorizationUrl).searchParams.get("include_granted_scopes")).toBe(
      "true",
    );
    responseScopes = expanded.scopes;
    responseRefreshToken = "expanded-cross-project-refresh-token"; // secret-scan-ok
    includeRefreshToken = true;
    await expect(
      expansionAdapter.oauthCallback({ state: expansionState, code: "expansion-code" }), // secret-scan-ok
    ).resolves.toMatchObject({ statusCode: 200 });
    const expandedMaterial = await service.resolveForIntegration(
      runtimeContext(HOME_PROJECT_ID),
      item.id,
    );
    try {
      expect(parseGoogleWorkspaceOAuthBundle(expandedMaterial)).toMatchObject({
        refreshToken: "expanded-cross-project-refresh-token", // secret-scan-ok
        scopes: [...expanded.scopes].sort(),
      });
    } finally {
      expandedMaterial.fill(0);
    }
    expect((await service.getManagedItem(operatorContext(HOME_PROJECT_ID), item.id)).id).toBe(
      item.id,
    );
    await expect(
      callbackAdapter.disconnect({
        credentialRef: { source: "vault", provider: "player-one", id: item.id },
        caller: caller(),
      }),
    ).rejects.toBeInstanceOf(VaultAccessDeniedError);
  });

  it("leaves an unshared cross-project Vault item blocked", async () => {
    const { item, service } = await createCapturedClient([CALLBACK_URL], HOME_PROJECT_ID);

    await expect(
      adapter({ service }).start({
        credentialRef: { source: "vault", provider: "player-one", id: item.id },
        options: { services: ["calendar"], access: "readwrite" },
        caller: caller(),
      }),
    ).rejects.toBeInstanceOf(VaultAccessDeniedError);
  });

  it("survives restart, stores only durable OAuth material and wakes the originating chat", async () => {
    const { item, service } = await createCapturedClient();
    const state = "restart-safe-state-token-1234567890";
    const started = (await adapter({
      service,
      stateToken: () => state,
      now: () => baseNow,
    }).start({
      credentialRef: { source: "vault", provider: "player-one", id: item.id },
      options: { services: ["calendar", "drive"], access: "readonly" },
      caller: caller(),
    })) as {
      authorizationUrl: string;
      scopes: string[];
    };

    const authorisationUrl = new URL(started.authorizationUrl);
    expect(authorisationUrl.origin).toBe("https://accounts.google.com");
    expect(authorisationUrl.searchParams.get("state")).toBe(state);
    expect(authorisationUrl.searchParams.get("access_type")).toBe("offline");
    expect(authorisationUrl.searchParams.get("prompt")).toBe("consent");
    expect(authorisationUrl.searchParams.get("redirect_uri")).toBe(CALLBACK_URL);

    const intentRow = getPlayerOneDb()
      .prepare("SELECT * FROM connection_oauth_intents WHERE id = ?")
      .get(state) as Record<string, unknown>;
    expect(JSON.stringify(intentRow)).not.toContain("workspace-client-secret");
    closePlayerOneDb();
    setPlayerOneDbPathForTests(dbPath);

    const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === "https://oauth2.googleapis.com/token") {
        expect(init?.method).toBe("POST");
        expect(String(init?.body)).toContain("code=google-code"); // secret-scan-ok
        expect(String(init?.body)).toContain("client_secret=workspace-client-secret"); // secret-scan-ok
        return new Response(
          JSON.stringify({
            access_token: "temporary-google-access-token", // secret-scan-ok
            refresh_token: "durable-google-refresh-token", // secret-scan-ok
            expires_in: 3600,
            token_type: "Bearer",
            scope: started.scopes.join(" "),
          }),
          { status: 200 },
        );
      }
      if (url === "https://openidconnect.googleapis.com/v1/userinfo") {
        expect(new Headers(init?.headers).get("Authorization")).toBe(
          "Bearer temporary-google-access-token", // secret-scan-ok
        );
        return new Response(
          JSON.stringify({ email: "workspace-admin@example.test", email_verified: true }), // pii-ok: reserved test domain
          { status: 200 },
        );
      }
      if (url === "https://oauth2.googleapis.com/revoke") {
        expect(String(init?.body)).toContain("token=durable-google-refresh-token"); // secret-scan-ok
        return new Response("", { status: 200 });
      }
      throw new Error(`unexpected URL: ${url}`);
    });
    const deliver = vi.fn(async () => ({ deliveryId: "delivery-1", status: "queued" as const }));
    const callbackAdapter = adapter({
      service,
      fetch: fetch as typeof globalThis.fetch,
      deliver,
      now: () => baseNow + 1_000,
    });
    const callback = await callbackAdapter.oauthCallback({ state, code: "google-code" }); // secret-scan-ok

    expect(callback.statusCode).toBe(200);
    expect(callback.html).toContain("Google Workspace connected");
    expect(callback.html).not.toContain("google-code");
    expect(callback.html).not.toContain("temporary-google-access-token");
    expect(callback.html).not.toContain("durable-google-refresh-token");

    const finalItem = await service.getManagedItem(operatorContext(), item.id);
    expect(finalItem.metadata).toMatchObject({
      kind: "oauth-bundle",
      tags: expect.arrayContaining(["google-workspace", "oauth"]),
      provenance: {
        provider: GOOGLE_WORKSPACE_BROKER_CONSUMER,
        accountHint: "workspace-admin@example.test", // pii-ok: reserved test domain
        consumers: expect.arrayContaining([GOOGLE_WORKSPACE_BROKER_CONSUMER]),
      },
    });
    const storedMaterial = await service.resolveForIntegration(runtimeContext(), item.id);
    try {
      expect(parseGoogleWorkspaceOAuthBundle(storedMaterial)).toEqual({
        version: 1,
        provider: GOOGLE_WORKSPACE_BROKER_CONSUMER,
        clientId: "workspace-client.apps.googleusercontent.com", // secret-scan-ok
        clientSecret: "workspace-client-secret", // secret-scan-ok
        refreshToken: "durable-google-refresh-token", // secret-scan-ok
        scopes: [...started.scopes].sort(),
        accountEmail: "workspace-admin@example.test", // pii-ok: reserved test domain
      });
      expect(storedMaterial.toString("utf8")).not.toContain("temporary-google-access-token");
    } finally {
      storedMaterial.fill(0);
    }

    expect(deliver).toHaveBeenCalledWith({
      sessionKey: SESSION_KEY,
      idempotencyKey: `google-workspace:${state}:connected`,
      input: {
        kind: "system",
        type: "connection-status",
        text: "Google connected as workspace-admin@example.test", // pii-ok: reserved test domain
        severity: "info",
        rollupKey: "connection:google-workspace",
        data: {
          adapter: "google-workspace",
          provider: "Google Workspace",
          status: "connected",
          connectionRef: {
            source: "connection",
            provider: "player-one",
            adapter: "google-workspace",
            id: item.id,
          },
          accountEmail: "workspace-admin@example.test", // pii-ok: reserved test domain
          services: ["calendar", "drive"],
        },
      },
      origin: { provider: "webchat", accountId: "owner", to: "chat-a" },
    });
    await expect(
      callbackAdapter.status({ connectionId: state, caller: caller() }),
    ).resolves.toMatchObject({
      status: "complete",
      accountEmail: "workspace-admin@example.test", // pii-ok: reserved test domain
    });

    const duplicate = await callbackAdapter.oauthCallback({ state, code: "same-code-again" }); // secret-scan-ok
    expect(duplicate.statusCode).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(deliver).toHaveBeenLastCalledWith(
      expect.objectContaining({ idempotencyKey: `google-workspace:${state}:connected` }),
    );

    await expect(
      callbackAdapter.disconnect({
        credentialRef: { source: "vault", provider: "player-one", id: item.id },
        caller: caller(),
      }),
    ).resolves.toMatchObject({ status: "disconnected", remoteRevocation: "confirmed" });
    expect((await service.getManagedItem(operatorContext(), item.id)).metadata.kind).toBe(
      "credential-bundle",
    );
    expect(await service.listItemGrants(operatorContext(), item.id)).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          principalType: "integration",
          principalId: GOOGLE_WORKSPACE_BROKER_CONSUMER,
        }),
      ]),
    );
    await expect(
      callbackAdapter.status({
        credentialRef: { source: "vault", provider: "player-one", id: item.id },
        caller: caller(),
      }),
    ).resolves.toMatchObject({ status: "not_connected" });
  });

  describe("opt-in Gmail settings", () => {
    const GMAIL_SETTINGS_BASIC = "https://www.googleapis.com/auth/gmail.settings.basic";

    function googleFetch(state: { scopes: string[]; refreshToken: string }) {
      return vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url === "https://oauth2.googleapis.com/token") {
          return new Response(
            JSON.stringify({
              access_token: "gmail-settings-access-token", // secret-scan-ok
              refresh_token: state.refreshToken, // secret-scan-ok: generated test token
              expires_in: 3600,
              token_type: "Bearer",
              scope: state.scopes.join(" "),
            }),
            { status: 200 },
          );
        }
        if (url === "https://openidconnect.googleapis.com/v1/userinfo") {
          return new Response(
            JSON.stringify({ email: "mailbox-owner@example.test", email_verified: true }), // pii-ok: reserved test domain
            { status: 200 },
          );
        }
        throw new Error(`unexpected URL: ${url}`);
      });
    }

    function capability(rows: unknown, id: string) {
      return (rows as Array<{ capability: string; access: string }>).find((row) => row.capability === id)
        ?.access;
    }

    it("requests gmail.settings.basic only when the operator turns it on", async () => {
      const { item, service } = await createCapturedClient();
      const state = "gmail-settings-new-state-1234567890";
      const started = (await adapter({ service, stateToken: () => state, now: () => baseNow }).start({
        credentialRef: { source: "vault", provider: "player-one", id: item.id },
        options: { services: ["gmail"], access: "readwrite", gmailSettings: true },
        caller: caller(),
      })) as { authorizationUrl: string; scopes: string[]; gmailSettings: boolean };

      expect(started.gmailSettings).toBe(true);
      expect(started.scopes).toContain(GMAIL_SETTINGS_BASIC);
      expect(started.scopes).toContain("https://www.googleapis.com/auth/gmail.modify");
      expect(started.scopes.some((scope) => scope.includes("settings.sharing"))).toBe(false);
      const requested = new URL(started.authorizationUrl).searchParams.get("scope")?.split(" ") ?? [];
      expect(requested).toEqual(started.scopes);

      const intentRow = getPlayerOneDb()
        .prepare("SELECT options_json FROM connection_oauth_intents WHERE id = ?")
        .get(state) as { options_json: string };
      expect(JSON.parse(intentRow.options_json)).toEqual({
        services: ["gmail"],
        access: "readwrite",
        gmailSettings: true,
      });

      const refused = adapter({ service }).start({
        credentialRef: { source: "vault", provider: "player-one", id: item.id },
        options: { services: ["calendar"], access: "readwrite", gmailSettings: true },
        caller: caller(),
      });
      await expect(refused).rejects.toThrow("Gmail settings needs Gmail selected with read and write access");
    });

    it("stores exactly the old options for a connection that does not opt in", async () => {
      const { item, service } = await createCapturedClient();
      const state = "gmail-settings-off-state-1234567890";
      const started = (await adapter({ service, stateToken: () => state, now: () => baseNow }).start({
        credentialRef: { source: "vault", provider: "player-one", id: item.id },
        options: { services: ["gmail"], access: "readwrite" },
        caller: caller(),
      })) as { scopes: string[] };

      expect(started.scopes).not.toContain(GMAIL_SETTINGS_BASIC);
      const intentRow = getPlayerOneDb()
        .prepare("SELECT options_json FROM connection_oauth_intents WHERE id = ?")
        .get(state) as { options_json: string };
      expect(JSON.parse(intentRow.options_json)).toEqual({ services: ["gmail"], access: "readwrite" });
    });

    it("reports granted and missing capabilities, then adds Gmail settings to an existing connection through re-consent", async () => {
      const { item, service } = await createCapturedClient();
      const ref = { source: "vault" as const, provider: "player-one" as const, id: item.id };

      // An existing connection made before the option: Calendar and Gmail read/write.
      const firstState = "gmail-settings-existing-state-1234567890";
      const first = (await adapter({ service, stateToken: () => firstState, now: () => baseNow }).start({
        credentialRef: ref,
        options: { services: ["calendar", "gmail"], access: "readwrite" },
        caller: caller(),
      })) as { scopes: string[] };
      const google = { scopes: first.scopes, refreshToken: "existing-refresh-token" }; // secret-scan-ok
      const fetch = googleFetch(google);
      const deliver = vi.fn(async () => ({ deliveryId: "delivery-settings", status: "queued" as const }));
      const live = adapter({ service, fetch: fetch as typeof globalThis.fetch, deliver, now: () => baseNow + 1_000 });
      const firstCallback = await live.oauthCallback({ state: firstState, code: "existing-code" }); // secret-scan-ok
      expect(firstCallback.statusCode).toBe(200);

      const before = (await live.status({ credentialRef: ref, caller: caller() })) as Record<string, unknown>;
      expect(before).toMatchObject({ status: "connected" });
      expect(capability(before.capabilities, "calendar")).toBe("readwrite");
      expect(capability(before.capabilities, "gmail")).toBe("readwrite");
      expect(capability(before.capabilities, "drive")).toBe("none");
      expect(capability(before.capabilities, "gmail-settings")).toBe("none");
      expect(JSON.stringify(before)).not.toContain("existing-refresh-token");

      // The filter command is refused before Google is asked, with the remedy.
      const connectionItem = await service.getManagedItem(operatorContext(), item.id);
      await expect(
        live.authorizeUse?.({
          item: {
            id: connectionItem.id,
            projectId: connectionItem.projectId,
            status: connectionItem.status,
            kind: connectionItem.metadata.kind,
            tags: connectionItem.metadata.tags,
            provenance: connectionItem.metadata.provenance,
          },
          capability: "gmail-settings",
          access: "readwrite",
          caller: caller(),
        }),
      ).rejects.toThrow('"gmailSettings":true');

      // Turning it on starts Google's incremental consent with the same connected item.
      const expandState = "gmail-settings-expand-state-1234567890";
      const expansion = (await adapter({ service, stateToken: () => expandState, now: () => baseNow + 2_000 }).start({
        credentialRef: ref,
        options: { services: ["gmail"], access: "readwrite", gmailSettings: true },
        caller: caller(),
      })) as { authorizationUrl: string; scopes: string[] };
      const url = new URL(expansion.authorizationUrl);
      expect(url.searchParams.get("include_granted_scopes")).toBe("true");
      expect(url.searchParams.get("prompt")).toBe("consent");
      expect(url.searchParams.get("scope")?.split(" ")).toContain(GMAIL_SETTINGS_BASIC);

      // An operator who unticks the new permission on Google's screen changes nothing.
      google.scopes = first.scopes;
      google.refreshToken = "declined-refresh-token"; // secret-scan-ok
      const expanding = adapter({
        service,
        fetch: fetch as typeof globalThis.fetch,
        deliver,
        now: () => baseNow + 3_000,
      });
      await expanding.oauthCallback({ state: expandState, code: "declined-code" }); // secret-scan-ok
      await expect(expanding.status({ connectionId: expandState, caller: caller() })).resolves.toMatchObject({
        status: "failed",
        errorCode: "missing_scopes",
        gmailSettings: true,
      });
      const unchanged = (await live.status({ credentialRef: ref, caller: caller() })) as Record<string, unknown>;
      expect(capability(unchanged.capabilities, "gmail-settings")).toBe("none");
      expect(capability(unchanged.capabilities, "calendar")).toBe("readwrite");

      // Accepting it: Google returns the earlier grant plus the new scope.
      const retryState = "gmail-settings-retry-state-1234567890";
      const retry = (await adapter({ service, stateToken: () => retryState, now: () => baseNow + 4_000 }).start({
        credentialRef: ref,
        options: { services: ["gmail"], access: "readwrite", gmailSettings: true },
        caller: caller(),
      })) as { scopes: string[] };
      google.scopes = [...new Set([...first.scopes, ...retry.scopes])];
      google.refreshToken = "settings-refresh-token"; // secret-scan-ok
      const accepting = adapter({
        service,
        fetch: fetch as typeof globalThis.fetch,
        deliver,
        now: () => baseNow + 5_000,
      });
      await accepting.oauthCallback({ state: retryState, code: "accepted-code" }); // secret-scan-ok

      const after = (await live.status({ credentialRef: ref, caller: caller() })) as Record<string, unknown>;
      expect(capability(after.capabilities, "gmail-settings")).toBe("readwrite");
      expect(capability(after.capabilities, "calendar")).toBe("readwrite");
      expect((await service.getManagedItem(operatorContext(), item.id)).id).toBe(item.id);
      expect(deliver).toHaveBeenLastCalledWith(
        expect.objectContaining({
          idempotencyKey: `google-workspace:${retryState}:connected`,
          input: expect.objectContaining({
            data: expect.objectContaining({ status: "connected", services: ["gmail"], gmailSettings: true }),
          }),
        }),
      );
      const stored = await service.resolveForIntegration(runtimeContext(), item.id);
      try {
        const bundle = parseGoogleWorkspaceOAuthBundle(stored);
        expect(bundle.scopes).toContain(GMAIL_SETTINGS_BASIC);
        expect(bundle.scopes).toContain("https://www.googleapis.com/auth/calendar");
        expect(bundle.scopes.some((scope) => scope.includes("settings.sharing"))).toBe(false);
      } finally {
        stored.fill(0);
      }
      await expect(
        live.authorizeUse?.({
          item: {
            id: connectionItem.id,
            projectId: connectionItem.projectId,
            status: "active",
            kind: "oauth-bundle",
            tags: connectionItem.metadata.tags,
            provenance: connectionItem.metadata.provenance,
          },
          capability: "gmail-settings",
          access: "readwrite",
          caller: caller(),
        }),
      ).resolves.toBeUndefined();
    });

    it("adds YouTube read-only to an existing connection by consent expansion without losing existing services", async () => {
      const YOUTUBE_READONLY = "https://www.googleapis.com/auth/youtube.readonly";
      const { item, service } = await createCapturedClient();
      const ref = { source: "vault" as const, provider: "player-one" as const, id: item.id };

      // Existing connection: Calendar and Drive read/write.
      const initialState = "youtube-expand-initial-state-1234567890";
      const initial = (await adapter({ service, stateToken: () => initialState, now: () => baseNow }).start({
        credentialRef: ref,
        options: { services: ["calendar", "drive"], access: "readwrite" },
        caller: caller(),
      })) as { scopes: string[] };
      const google = { scopes: initial.scopes, refreshToken: "yt-initial-refresh-token" }; // secret-scan-ok
      const fetch = googleFetch(google);
      const deliver = vi.fn(async () => ({ deliveryId: "delivery-youtube", status: "queued" as const }));
      const live = adapter({ service, fetch: fetch as typeof globalThis.fetch, deliver, now: () => baseNow + 1_000 });
      await live.oauthCallback({ state: initialState, code: "yt-initial-code" }); // secret-scan-ok

      const before = (await live.status({ credentialRef: ref, caller: caller() })) as Record<string, unknown>;
      expect(capability(before.capabilities, "calendar")).toBe("readwrite");
      expect(capability(before.capabilities, "drive")).toBe("readwrite");
      expect(capability(before.capabilities, "youtube")).toBe("none");

      // Declining YouTube on Google's screen keeps the previous grant untouched.
      const declinedState = "youtube-expand-declined-state-1234567890";
      const declined = (await adapter({ service, stateToken: () => declinedState, now: () => baseNow + 2_000 }).start({
        credentialRef: ref,
        options: { services: ["youtube"], access: "readonly" },
        caller: caller(),
      })) as { authorizationUrl: string; scopes: string[] };
      const expandUrl = new URL(declined.authorizationUrl);
      expect(expandUrl.searchParams.get("include_granted_scopes")).toBe("true");
      expect(expandUrl.searchParams.get("scope")?.split(" ")).toContain(YOUTUBE_READONLY);

      google.scopes = initial.scopes;
      const declining = adapter({
        service,
        fetch: fetch as typeof globalThis.fetch,
        deliver,
        now: () => baseNow + 3_000,
      });
      await declining.oauthCallback({
        state: declinedState,
        code: "yt-declined-code", // secret-scan-ok
      });
      const unchanged = (await live.status({ credentialRef: ref, caller: caller() })) as Record<string, unknown>;
      expect(capability(unchanged.capabilities, "calendar")).toBe("readwrite");
      expect(capability(unchanged.capabilities, "drive")).toBe("readwrite");
      expect(capability(unchanged.capabilities, "youtube")).toBe("none");

      // Approving YouTube keeps Calendar and Drive read/write and adds YouTube read-only.
      const expandState = "youtube-expand-accept-state-1234567890";
      const expansion = (await adapter({ service, stateToken: () => expandState, now: () => baseNow + 4_000 }).start({
        credentialRef: ref,
        options: { services: ["youtube"], access: "readonly" },
        caller: caller(),
      })) as { scopes: string[] };
      google.scopes = [...new Set([...initial.scopes, ...expansion.scopes])];
      google.refreshToken = "yt-expanded-refresh-token"; // secret-scan-ok
      const accepting = adapter({
        service,
        fetch: fetch as typeof globalThis.fetch,
        deliver,
        now: () => baseNow + 5_000,
      });
      await accepting.oauthCallback({
        state: expandState,
        code: "yt-accepted-code", // secret-scan-ok
      });

      const after = (await live.status({ credentialRef: ref, caller: caller() })) as Record<string, unknown>;
      expect(capability(after.capabilities, "calendar")).toBe("readwrite");
      expect(capability(after.capabilities, "drive")).toBe("readwrite");
      expect(capability(after.capabilities, "youtube")).toBe("readonly");
      expect((await service.getManagedItem(operatorContext(), item.id)).id).toBe(item.id);

      const connectionItem = await service.getManagedItem(operatorContext(), item.id);
      const itemView = {
        id: connectionItem.id,
        projectId: connectionItem.projectId,
        status: "active",
        kind: "oauth-bundle",
        tags: connectionItem.metadata.tags,
        provenance: connectionItem.metadata.provenance,
      };
      await expect(
        live.authorizeUse?.({ item: itemView, capability: "youtube", access: "readonly", caller: caller() }),
      ).resolves.toBeUndefined();
      await expect(
        live.authorizeUse?.({ item: itemView, capability: "calendar", access: "readwrite", caller: caller() }),
      ).resolves.toBeUndefined();
      await expect(
        live.authorizeUse?.({ item: itemView, capability: "drive", access: "readwrite", caller: caller() }),
      ).resolves.toBeUndefined();
      await expect(
        live.authorizeUse?.({ item: itemView, capability: "youtube", access: "readwrite", caller: caller() }),
      ).rejects.toThrow("YouTube supports read-only access only");
    });
  });

  it("drops an unusable response, cleans the temporary grant and delivers a safe failure", async () => {
    const { item, service } = await createCapturedClient();
    const state = "missing-refresh-token-state-1234567890";
    await adapter({ service, stateToken: () => state, now: () => baseNow }).start({
      credentialRef: { source: "vault", provider: "player-one", id: item.id },
      options: { services: ["drive"], access: "readwrite" },
      caller: caller(),
    });
    const fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            access_token: "temporary-token-without-refresh", // secret-scan-ok
            expires_in: 3600,
            token_type: "Bearer",
          }),
          { status: 200 },
        ),
    );
    const deliver = vi.fn(async () => ({
      deliveryId: "delivery-failed",
      status: "queued" as const,
    }));
    const failedAdapter = adapter({
      service,
      fetch: fetch as typeof globalThis.fetch,
      deliver,
      now: () => baseNow + 1_000,
    });
    const callback = await failedAdapter.oauthCallback({ state, code: "single-use-code" }); // secret-scan-ok

    expect(callback.statusCode).toBe(200);
    expect(callback.html).toContain("Connection not completed");
    expect(callback.html).not.toContain("temporary-token-without-refresh");
    expect((await service.getManagedItem(operatorContext(), item.id)).metadata.kind).toBe(
      "credential-bundle",
    );
    expect(await service.listItemGrants(operatorContext(), item.id)).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          principalType: "integration",
          principalId: "google-workspace-setup",
        }),
      ]),
    );
    expect(deliver).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: SESSION_KEY,
        idempotencyKey: `google-workspace:${state}:failed`,
        input: expect.objectContaining({
          kind: "system",
          type: "connection-status",
          text: "Google sign-in was not completed. Ask here to try again.",
          severity: "error",
          data: expect.objectContaining({
            provider: "Google Workspace",
            status: "failed",
            errorCode: "missing_refresh_token",
          }),
        }),
      }),
    );
    await expect(
      failedAdapter.status({ connectionId: state, caller: caller() }),
    ).resolves.toMatchObject({ status: "failed", errorCode: "missing_refresh_token" });
  });

  describe("Google callback chat status lines", () => {
    it("posts 'Google connected' when Google returns no verified email hint", async () => {
      const { item, service } = await createCapturedClient();
      const state = "google-connected-no-hint-1234567890";
      const started = (await adapter({ service, stateToken: () => state, now: () => baseNow }).start({
        credentialRef: { source: "vault", provider: "player-one", id: item.id },
        options: { services: ["gmail"], access: "readwrite" },
        caller: caller(),
      })) as { scopes: string[] };
      const fetch = vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url === "https://oauth2.googleapis.com/token") {
          return new Response(
            JSON.stringify({
              access_token: "google-no-hint-access-token", // secret-scan-ok
              refresh_token: "google-no-hint-refresh-token", // secret-scan-ok
              expires_in: 3600,
              token_type: "Bearer",
              scope: started.scopes.join(" "),
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ email_verified: false }), { status: 200 });
      });
      const deliver = vi.fn(async () => ({ deliveryId: "delivery-connected-no-hint", status: "queued" as const }));
      await adapter({ service, fetch: fetch as typeof globalThis.fetch, deliver, now: () => baseNow + 1_000 }).oauthCallback({
        state,
        code: "code-no-hint", // secret-scan-ok
      });

      expect(deliver).toHaveBeenCalledWith(
        expect.objectContaining({
          input: expect.objectContaining({
            type: "connection-status",
            text: "Google connected",
            severity: "info",
          }),
        }),
      );
    });

    it("names the unticked service on missing_scopes and keeps errorCode in card data", async () => {
      const { item, service } = await createCapturedClient();
      const state = "google-missing-gmail-scope-1234567890";
      await adapter({ service, stateToken: () => state, now: () => baseNow }).start({
        credentialRef: { source: "vault", provider: "player-one", id: item.id },
        options: { services: ["gmail"], access: "readwrite" },
        caller: caller(),
      });
      const fetch = vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              access_token: "google-missing-scope-token", // secret-scan-ok
              refresh_token: "google-missing-scope-refresh", // secret-scan-ok
              expires_in: 3600,
              token_type: "Bearer",
              scope:
                "openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile",
            }),
            { status: 200 },
          ),
      );
      const deliver = vi.fn(async () => ({ deliveryId: "delivery-missing-gmail", status: "queued" as const }));
      await adapter({ service, fetch: fetch as typeof globalThis.fetch, deliver, now: () => baseNow + 1_000 }).oauthCallback({
        state,
        code: "code-missing-gmail", // secret-scan-ok
      });

      expect(deliver).toHaveBeenCalledWith(
        expect.objectContaining({
          input: expect.objectContaining({
            type: "connection-status",
            text: "Google sign-in was not completed: the Gmail permission was left unticked on Google's screen. Ask here for a new link, and tick it this time.",
            severity: "error",
            data: expect.objectContaining({
              status: "failed",
              errorCode: "missing_scopes",
            }),
          }),
        }),
      );
    });

    it("names multiple unticked services and falls back to 'a permission' when no service scope is missing", async () => {
      const { item, service } = await createCapturedClient();
      const multiState = "google-missing-multi-scope-1234567890";
      await adapter({ service, stateToken: () => multiState, now: () => baseNow }).start({
        credentialRef: { source: "vault", provider: "player-one", id: item.id },
        options: { services: ["gmail", "calendar"], access: "readwrite" },
        caller: caller(),
      });
      const deliverMulti = vi.fn(async () => ({ deliveryId: "delivery-missing-multi", status: "queued" as const }));
      await adapter({
        service,
        fetch: vi.fn(
          async () =>
            new Response(
              JSON.stringify({
                access_token: "google-multi-scope-token", // secret-scan-ok
                refresh_token: "google-multi-scope-refresh", // secret-scan-ok
                expires_in: 3600,
                token_type: "Bearer",
                scope:
                  "openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile",
              }),
              { status: 200 },
            ),
        ) as typeof globalThis.fetch,
        deliver: deliverMulti,
        now: () => baseNow + 1_000,
      }).oauthCallback({ state: multiState, code: "code-missing-multi" }); // secret-scan-ok

      expect(deliverMulti).toHaveBeenCalledWith(
        expect.objectContaining({
          input: expect.objectContaining({
            text: "Google sign-in was not completed: the Calendar and Gmail permission was left unticked on Google's screen. Ask here for a new link, and tick it this time.",
            data: expect.objectContaining({ errorCode: "missing_scopes" }),
          }),
        }),
      );

      // Only identity scope missing -> fallback "a permission".
      const fallbackState = "google-missing-identity-scope-1234567890";
      await adapter({ service, stateToken: () => fallbackState, now: () => baseNow + 2_000 }).start({
        credentialRef: { source: "vault", provider: "player-one", id: item.id },
        options: { services: ["gmail"], access: "readwrite" },
        caller: caller(),
      });
      const deliverFallback = vi.fn(async () => ({ deliveryId: "delivery-missing-fallback", status: "queued" as const }));
      await adapter({
        service,
        fetch: vi.fn(
          async () =>
            new Response(
              JSON.stringify({
                access_token: "google-fallback-scope-token", // secret-scan-ok
                refresh_token: "google-fallback-scope-refresh", // secret-scan-ok
                expires_in: 3600,
                token_type: "Bearer",
                scope: "openid https://www.googleapis.com/auth/gmail.modify",
              }),
              { status: 200 },
            ),
        ) as typeof globalThis.fetch,
        deliver: deliverFallback,
        now: () => baseNow + 3_000,
      }).oauthCallback({ state: fallbackState, code: "code-missing-identity" }); // secret-scan-ok

      expect(deliverFallback).toHaveBeenCalledWith(
        expect.objectContaining({
          input: expect.objectContaining({
            text: "Google sign-in was not completed: a permission was left unticked on Google's screen. Ask here for a new link, and tick it this time.",
            data: expect.objectContaining({ errorCode: "missing_scopes" }),
          }),
        }),
      );
    });

    it("posts the cancelled line on access_denied and keeps errorCode in card data", async () => {
      const { item, service } = await createCapturedClient();
      const state = "google-access-denied-state-1234567890";
      await adapter({ service, stateToken: () => state, now: () => baseNow }).start({
        credentialRef: { source: "vault", provider: "player-one", id: item.id },
        options: { services: ["gmail"], access: "readwrite" },
        caller: caller(),
      });
      const deliver = vi.fn(async () => ({ deliveryId: "delivery-denied", status: "queued" as const }));
      await adapter({ service, deliver, now: () => baseNow + 1_000 }).oauthCallback({
        state,
        error: "access_denied",
      });

      expect(deliver).toHaveBeenCalledWith(
        expect.objectContaining({
          input: expect.objectContaining({
            type: "connection-status",
            text: "Google sign-in was cancelled. Ask here for a new link when you're ready.",
            severity: "error",
            data: expect.objectContaining({
              status: "failed",
              errorCode: "access_denied",
            }),
          }),
        }),
      );
    });
  });
});
