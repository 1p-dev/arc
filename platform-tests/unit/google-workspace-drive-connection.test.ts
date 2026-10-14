import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createGoogleWorkspaceConnectionAdapter,
  type GoogleWorkspaceConnectionAdapterDependencies,
} from "../../runtime/src/connections/google-workspace.js";
import { ensureGoogleRuntimeGrant } from "../../runtime/src/connections/google-workspace-config.js";
import {
  GOOGLE_WORKSPACE_BROKER_CONSUMER,
  serializeGoogleWorkspaceOAuthBundle,
} from "../../runtime/src/connections/google-workspace-oauth.js";
import { StaticVaultKeyProvider } from "../../runtime/src/vault/key-provider.js";
import {
  closeVaultRuntimeForTests,
  getVaultService,
  setVaultRuntimeOptionsForTests,
} from "../../runtime/src/vault/runtime.js";

const PROJECT_ID = "drive-project";
const SESSION_KEY = "agent:main:aa:drive-setup";
const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive";
const DRIVE_USER_EMAIL = "drive-user@example.test"; // pii-ok -- reserved placeholder domain
const FIRST_EMAIL = "first@example.test"; // pii-ok -- reserved placeholder domain
const SECOND_EMAIL = "second@example.test"; // pii-ok -- reserved placeholder domain
const READY_EMAIL = "ready@example.test"; // pii-ok -- reserved placeholder domain
const INCOMPLETE_EMAIL = "incomplete@example.test"; // pii-ok -- reserved placeholder domain

function operatorContext() {
  return {
    principalType: "operator" as const,
    principalId: "drive-connection-test",
    projectId: PROJECT_ID,
    consumer: "drive-connection-test",
    purpose: "test Google Drive readiness",
    operator: true,
  };
}

function caller() {
  return {
    sessionKey: SESSION_KEY,
    agentId: "main",
    projectId: PROJECT_ID,
  };
}

describe("Google Workspace Drive readiness", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "player-one-google-drive-readiness-"));
    setVaultRuntimeOptionsForTests({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-v1",
        keys: { "test-v1": Buffer.alloc(32, 7) },
        protection: "memory",
      }),
    });
  });

  afterEach(async () => {
    closeVaultRuntimeForTests();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 10 });
  });

  async function createConnection(scopes: string[], accountEmail = DRIVE_USER_EMAIL) {
    const service = await getVaultService();
    const material = serializeGoogleWorkspaceOAuthBundle({
      clientId: "drive-client.apps.googleusercontent.com", // secret-scan-ok: fixture
      clientSecret: "drive-client-secret", // secret-scan-ok: fixture
      refreshToken: "drive-refresh-token", // secret-scan-ok: fixture
      scopes,
      accountEmail,
    });
    try {
      const item = await service.createItem(operatorContext(), {
        metadata: {
          kind: "oauth-bundle",
          title: `Google Workspace (${accountEmail})`,
          tags: ["google-workspace", "oauth"],
          aliases: ["google workspace", accountEmail],
          provenance: {
            sourceType: "google-workspace-oauth",
            sourceId: `google-workspace-oauth:${accountEmail}`,
            sourceName: "Google Workspace OAuth",
            provider: GOOGLE_WORKSPACE_BROKER_CONSUMER,
            accountHint: accountEmail,
            consumers: [GOOGLE_WORKSPACE_BROKER_CONSUMER],
          },
        },
        material,
      });
      await service.grantItem(operatorContext(), {
        itemId: item.id,
        principalType: "agent",
        principalId: "main",
        projectId: PROJECT_ID,
        actions: ["discover", "use"],
      });
      await ensureGoogleRuntimeGrant(service, operatorContext(), item);
      return { item, service };
    } finally {
      material.fill(0);
    }
  }

  function adapter(
    overrides: Partial<GoogleWorkspaceConnectionAdapterDependencies> = {},
  ) {
    return createGoogleWorkspaceConnectionAdapter({
      callbackUrl: "https://tenant.example.test/oauth/google-workspace/callback",
      deliver: async () => ({ deliveryId: "unused", status: "queued" }),
      ...overrides,
    });
  }

  it("finds a usable read/write account and returns trusted rclone credentials on demand", async () => {
    const { item, service } = await createConnection(["openid", DRIVE_SCOPE]);
    const fetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "https://oauth2.googleapis.com/token") {
        return new Response(
          JSON.stringify({
            access_token: "temporary-drive-token", // secret-scan-ok: fixture
            expires_in: 3600,
            token_type: "Bearer",
          }),
          { status: 200 },
        );
      }
      if (url === "https://www.googleapis.com/drive/v3/about?fields=user%28emailAddress%29") {
        return new Response(
          JSON.stringify({ user: { emailAddress: DRIVE_USER_EMAIL } }),
          { status: 200 },
        );
      }
      throw new Error(`unexpected URL: ${url}`);
    });
    const connection = adapter({ service, fetch: fetch as typeof globalThis.fetch });

    await expect(connection.driveReadiness({ caller: caller() })).resolves.toEqual({
      status: "ready",
      connectionId: item.id,
      accountEmail: DRIVE_USER_EMAIL,
    });
    await expect(
      connection.driveCredentials({ connectionId: item.id, caller: caller() }),
    ).resolves.toMatchObject({
      connectionId: item.id,
      accountEmail: DRIVE_USER_EMAIL,
      clientId: "drive-client.apps.googleusercontent.com", // secret-scan-ok: fixture
      clientSecret: "drive-client-secret", // secret-scan-ok: fixture
      refreshToken: "drive-refresh-token", // secret-scan-ok: fixture
      accessToken: "temporary-drive-token", // secret-scan-ok: fixture
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("reports a missing read/write scope before making a Google request", async () => {
    const { item, service } = await createConnection([
      "openid",
      "https://www.googleapis.com/auth/drive.readonly",
    ]);
    const fetch = vi.fn();

    await expect(
      adapter({ service, fetch: fetch as typeof globalThis.fetch }).driveReadiness({
        connectionId: item.id,
        caller: caller(),
      }),
    ).resolves.toEqual({
      status: "missing_scope",
      connectionId: item.id,
      accountEmail: DRIVE_USER_EMAIL,
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("asks which account to expand when several connected accounts lack Drive access", async () => {
    const first = await createConnection(["openid"], FIRST_EMAIL);
    const second = await createConnection(["openid"], SECOND_EMAIL);
    const fetch = vi.fn();

    await expect(
      adapter({ service: first.service, fetch: fetch as typeof globalThis.fetch }).driveReadiness({
        caller: caller(),
      }),
    ).resolves.toEqual({
      status: "choose_account",
      accounts: expect.arrayContaining([
        { connectionId: first.item.id, accountEmail: FIRST_EMAIL },
        { connectionId: second.item.id, accountEmail: SECOND_EMAIL },
      ]),
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("asks which account to use when one of several accounts is already ready", async () => {
    const ready = await createConnection(["openid", DRIVE_SCOPE], READY_EMAIL);
    const incomplete = await createConnection(["openid"], INCOMPLETE_EMAIL);
    const fetch = vi.fn(async (input: string | URL | Request) => {
      if (String(input) === "https://oauth2.googleapis.com/token") {
        return new Response(
          JSON.stringify({ access_token: "drive-token", expires_in: 3600, token_type: "Bearer" }), // secret-scan-ok: fixture
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ user: { emailAddress: READY_EMAIL } }), {
        status: 200,
      });
    });

    await expect(
      adapter({ service: ready.service, fetch: fetch as typeof globalThis.fetch }).driveReadiness({
        caller: caller(),
      }),
    ).resolves.toEqual({
      status: "choose_account",
      accounts: expect.arrayContaining([
        { connectionId: ready.item.id, accountEmail: READY_EMAIL },
        { connectionId: incomplete.item.id, accountEmail: INCOMPLETE_EMAIL },
      ]),
    });
  });

  it("distinguishes a disabled Drive API from a temporary failure", async () => {
    const { item, service } = await createConnection(["openid", DRIVE_SCOPE]);
    const fetch = vi.fn(async (input: string | URL | Request) => {
      if (String(input) === "https://oauth2.googleapis.com/token") {
        return new Response(
          JSON.stringify({ access_token: "drive-token", expires_in: 3600, token_type: "Bearer" }), // secret-scan-ok: fixture
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          error: {
            code: 403,
            status: "PERMISSION_DENIED",
            message: "Google Drive API has not been used in project 123 before or it is disabled.",
            details: [{ reason: "SERVICE_DISABLED" }],
          },
        }),
        { status: 403 },
      );
    });

    await expect(
      adapter({ service, fetch: fetch as typeof globalThis.fetch }).driveReadiness({
        connectionId: item.id,
        caller: caller(),
      }),
    ).resolves.toEqual({
      status: "api_disabled",
      connectionId: item.id,
      accountEmail: DRIVE_USER_EMAIL,
    });
  });
});
