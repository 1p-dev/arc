import { describe, expect, it, vi } from "vitest";
import { isThrownPlatformRefusal } from "../agents/tools/tool-refusal.js";
import { VaultAccessDeniedError } from "../vault/service.js";
import { googleWorkspaceScopes, normalizeGoogleWorkspaceOptions } from "./google-workspace-config.js";
import { GoogleWorkspaceAccessTokenProjector, serializeGoogleWorkspaceOAuthBundle } from "./google-workspace-oauth.js";
import { createConnectionService } from "./service.js";

function connectedGoogleItem() {
  return {
    id: "google-account-1",
    status: "active",
    kind: "oauth-bundle",
    tags: ["google-workspace"],
    provenance: { provider: "google-workspace" },
  };
}

describe("generic connection service", () => {
  it("publishes staged setup forms from the adapter catalogue", async () => {
    const service = createConnectionService({
      callbackUrl: "https://tenant.example.test/connections/google-workspace/callback",
      deliver: vi.fn(),
      store: {} as any,
      service: {} as any,
    });

    await expect(service.runtime.catalogue()).resolves.toEqual([
      expect.objectContaining({ id: "box" }),
      expect.objectContaining({ id: "dropbox" }),
      expect.objectContaining({
        id: "google-workspace",
        setup: {
          steps: [
            expect.objectContaining({ id: "options", stage: "options" }),
            expect.objectContaining({ id: "credentials", stage: "credentials" }),
          ],
        },
      }),
      expect.objectContaining({ id: "microsoft-365" }),
      expect.objectContaining({ id: "onedrive" }),
    ]);
  });

  it("turns an assigned connection capability into the requested Vault transport", async () => {
    const checkItemAccess = vi.fn(async () => ({
      allowed: true,
      item: connectedGoogleItem(),
    }));
    const requestUse = vi.fn(async () => ({
      status: "already-granted" as const,
      binding: { id: "binding-1" },
    }));
    const service = createConnectionService({
      callbackUrl: "https://tenant.example.test/connections/google-workspace/callback",
      deliver: vi.fn(),
      store: {} as any,
      service: {
        checkItemAccess,
        requestUse,
        resolveForIntegration: vi.fn(async () =>
          serializeGoogleWorkspaceOAuthBundle({
            clientId: "client-id",
            clientSecret: "client-secret", // secret-scan-ok: fixture
            refreshToken: "refresh-token", // secret-scan-ok: fixture
            scopes: ["https://www.googleapis.com/auth/calendar"],
          }),
        ),
      } as any,
    });

    await expect(
      service.runtime.prepareUse({
        connectionRef: {
          source: "connection",
          provider: "player-one",
          adapter: "google-workspace",
          id: "google-account-1",
        },
        capability: "calendar",
        access: "readwrite",
        caller: {
          agentId: "main",
          sessionKey: "agent:main:chat-1",
          projectId: "project-1",
        },
      }),
    ).resolves.toEqual({
      status: "ready",
      connectionRef: {
        source: "connection",
        provider: "player-one",
        adapter: "google-workspace",
        id: "google-account-1",
      },
      bindingId: "binding-1",
      consumer: "google-workspace",
      purpose: "use Google Calendar read/write through a connected runtime",
    });
    expect(requestUse).toHaveBeenCalledWith(
      expect.objectContaining({
        principalId: "main",
        projectId: "project-1",
        consumer: "google-workspace",
      }),
      expect.objectContaining({
        itemId: "google-account-1",
        policy: expect.objectContaining({
          protocol: "http",
          transport: "structured",
          host: "www.googleapis.com",
          methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
          pathPrefixes: ["/calendar/v3/"],
        }),
        limits: { maxConcurrentRequests: 1 },
      }),
    );

    await expect(
      service.runtime.prepareUse({
        connectionRef: {
          source: "connection",
          provider: "player-one",
          adapter: "google-workspace",
          id: "google-account-1",
        },
        capability: "calendar",
        access: "readonly",
        transport: "proxy",
        caller: {
          agentId: "main",
          sessionKey: "agent:main:chat-1",
          projectId: "project-1",
        },
      }),
    ).resolves.toMatchObject({
      bindingId: "binding-1",
      consumer: "google-workspace",
      purpose: "use Google Calendar read-only through a connected runtime",
    });
    expect(requestUse).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        policy: expect.objectContaining({
          protocol: "http",
          transport: "proxy",
          methods: ["GET", "HEAD"],
          envAliases: ["GOOGLE_WORKSPACE_CLI_TOKEN"],
        }),
      }),
    );
  });

  it("refreshes Google OAuth material for a structured Flowdown binding", async () => {
    const material = serializeGoogleWorkspaceOAuthBundle({
      clientId: "client-id", // secret-scan-ok: fixture
      clientSecret: "client-secret", // secret-scan-ok: fixture
      refreshToken: "refresh-token", // secret-scan-ok: fixture
      scopes: ["https://www.googleapis.com/auth/calendar"],
    });
    const projector = new GoogleWorkspaceAccessTokenProjector({
      fetch: vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              access_token: "short-lived-token", // secret-scan-ok: fixture
              expires_in: 3_600,
              token_type: "Bearer",
            }),
            { status: 200 },
          ),
      ),
    });

    const token = await projector.project({
      material,
      binding: {
        consumer: "google-workspace",
        policy: {
          protocol: "http",
          transport: "structured",
          scheme: "https",
          host: "www.googleapis.com",
          port: 443,
          methods: ["GET"],
          pathPrefixes: ["/calendar/v3/"],
          injection: { type: "bearer" },
          envAliases: [],
          allowPrivateNetwork: false,
          allowSameOriginRedirects: false,
          maxRequestBytes: 1024,
          maxResponseBytes: 1024,
          responseMode: "full",
        },
      },
      session: {
        consumer: "google-workspace",
        itemId: "google-account-1",
        itemVersion: 1,
      },
      context: { consumer: "google-workspace" },
    } as any);

    expect(token.toString("utf8")).toBe("short-lived-token"); // secret-scan-ok: fixture
    token.fill(0);
    material.fill(0);
    projector.clear();
  });

  it("refuses a capability that the connected Google OAuth scopes did not grant", async () => {
    const requestUse = vi.fn();
    const service = createConnectionService({
      callbackUrl: "https://tenant.example.test/connections/google-workspace/callback",
      deliver: vi.fn(),
      store: {} as any,
      service: {
        checkItemAccess: vi.fn(async () => ({
          allowed: true,
          item: connectedGoogleItem(),
        })),
        resolveForIntegration: vi.fn(async () =>
          serializeGoogleWorkspaceOAuthBundle({
            clientId: "client-id",
            clientSecret: "client-secret", // secret-scan-ok: fixture
            refreshToken: "refresh-token", // secret-scan-ok: fixture
            scopes: ["https://www.googleapis.com/auth/calendar"],
          }),
        ),
        requestUse,
      } as any,
    });

    await expect(
      service.runtime.prepareUse({
        connectionRef: {
          source: "connection",
          provider: "player-one",
          adapter: "google-workspace",
          id: "google-account-1",
        },
        capability: "gmail",
        access: "readonly",
        caller: {
          agentId: "flow:workspace:mail",
          sessionKey: "flow-run:run-1",
          projectId: "project-1",
        },
      }),
    ).rejects.toThrow(/Gmail read-only access was not granted/u);
    expect(requestUse).not.toHaveBeenCalled();
  });

  /** A Google Workspace use request against a stored grant holding exactly `scopes`. */
  function prepareGoogleUse(scopes: string[], capability: string, access: "readonly" | "readwrite") {
    const requestUse = vi.fn(async () => ({
      status: "already-granted" as const,
      binding: { id: "binding-settings" },
    }));
    const service = createConnectionService({
      callbackUrl: "https://tenant.example.test/connections/google-workspace/callback",
      deliver: vi.fn(),
      store: {} as any,
      service: {
        checkItemAccess: vi.fn(async () => ({ allowed: true, item: connectedGoogleItem() })),
        resolveForIntegration: vi.fn(async () =>
          serializeGoogleWorkspaceOAuthBundle({
            clientId: "client-id",
            clientSecret: "client-secret", // secret-scan-ok: fixture
            refreshToken: "refresh-token", // secret-scan-ok: fixture
            scopes,
          }),
        ),
        requestUse,
      } as any,
    });
    const prepare = () =>
      service.runtime.prepareUse({
        connectionRef: {
          source: "connection",
          provider: "player-one",
          adapter: "google-workspace",
          id: "google-account-1",
        },
        capability,
        access,
        transport: "proxy",
        caller: { agentId: "main", sessionKey: "agent:main:chat-1", projectId: "project-1" },
      });
    return { prepare, requestUse };
  }

  describe("Gmail settings", () => {
    const GMAIL_MODIFY = "https://www.googleapis.com/auth/gmail.modify";
    const GMAIL_SETTINGS_BASIC = "https://www.googleapis.com/auth/gmail.settings.basic";

    const serviceWithScopes = (scopes: string[]) => prepareGoogleUse(scopes, "gmail-settings", "readwrite");

    it("refuses a filter change on Gmail read/write alone with the remedy, not Google's 403", async () => {
      const { prepare, requestUse } = serviceWithScopes([GMAIL_MODIFY]);

      const refusal = await prepare().then(
        () => undefined,
        (error: unknown) => error,
      );

      expect(isThrownPlatformRefusal(refusal)).toBe(true);
      const message = (refusal as Error).message;
      expect(message).toContain("Gmail settings: filters and vacation reply is not turned on");
      expect(message).toContain("Do not retry this command");
      expect(message).toContain('action "start"');
      expect(message).toContain('"gmailSettings":true');
      expect(message).toContain("archive, delete or relabel incoming mail");
      expect(requestUse).not.toHaveBeenCalled();
    });

    it("binds Gmail's own host and paths once the settings scope is granted", async () => {
      const { prepare, requestUse } = serviceWithScopes([GMAIL_MODIFY, GMAIL_SETTINGS_BASIC]);

      await expect(prepare()).resolves.toMatchObject({
        bindingId: "binding-settings",
        purpose: "use Gmail settings: filters and vacation reply read/write through a connected runtime",
      });
      expect(requestUse).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          policy: expect.objectContaining({
            host: "gmail.googleapis.com",
            pathPrefixes: ["/gmail/v1/", "/upload/gmail/v1/"],
            methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
          }),
        }),
      );
    });

    it("refuses the settings capability on a read-only Gmail grant even with the settings scope", async () => {
      const { prepare, requestUse } = serviceWithScopes([
        "https://www.googleapis.com/auth/gmail.readonly",
        GMAIL_SETTINGS_BASIC,
      ]);

      await expect(prepare()).rejects.toThrow("is not turned on for this Google Workspace connection");
      expect(requestUse).not.toHaveBeenCalled();
    });
  });

  describe("Workspace admin", () => {
    const adminScopes = (access: "readonly" | "readwrite") =>
      googleWorkspaceScopes(normalizeGoogleWorkspaceOptions({ services: ["admin"], access }));

    it("binds only the Directory API path on the admin host", async () => {
      const { prepare, requestUse } = prepareGoogleUse(adminScopes("readwrite"), "admin", "readwrite");

      await expect(prepare()).resolves.toMatchObject({ bindingId: "binding-settings" });
      expect(requestUse).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          policy: expect.objectContaining({ host: "admin.googleapis.com", pathPrefixes: ["/admin/directory/v1/"] }),
        }),
      );
    });

    it("refuses an admin write on a read-only admin grant", async () => {
      const { prepare, requestUse } = prepareGoogleUse(adminScopes("readonly"), "admin", "readwrite");

      await expect(prepare()).rejects.toThrow(/read\/write access was not granted/u);
      expect(requestUse).not.toHaveBeenCalled();
    });

    it("offers no Groups settings capability, even on a grant that holds its scope", async () => {
      const groupsSettingsScope = "https://www.googleapis.com/auth/apps.groups.settings";
      const { prepare, requestUse } = prepareGoogleUse(
        [...adminScopes("readwrite"), groupsSettingsScope],
        "groupssettings",
        "readwrite",
      );

      await expect(prepare()).rejects.toThrow(/capability must use/u);
      expect(requestUse).not.toHaveBeenCalled();
    });

    it("binds Reports and Data Transfer each to its own path on the admin host", async () => {
      for (const [capability, prefix] of [
        ["admin-reports", "/admin/reports/v1/"],
        ["admin-datatransfer", "/admin/datatransfer/v1/"],
      ] as const) {
        const { prepare, requestUse } = prepareGoogleUse(adminScopes("readwrite"), capability, "readonly");

        await expect(prepare()).resolves.toMatchObject({ bindingId: "binding-settings" });
        expect(requestUse).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            policy: expect.objectContaining({ host: "admin.googleapis.com", pathPrefixes: [prefix] }),
          }),
        );
      }
    });

    it("asks a connection approved before Reports existed to approve it once, keeping its Directory access", async () => {
      const directoryOnly = adminScopes("readwrite").filter(
        (scope) => !scope.includes("admin.reports.") && !scope.includes("admin.datatransfer"),
      );
      const reports = prepareGoogleUse(directoryOnly, "admin-reports", "readonly");
      const refusal = await reports.prepare().then(
        () => undefined,
        (error: unknown) => error,
      );

      expect(isThrownPlatformRefusal(refusal)).toBe(true);
      expect((refusal as Error).message).toContain("It comes with Workspace admin");
      expect((refusal as Error).message).toContain('{"services":["admin"]}');
      expect(reports.requestUse).not.toHaveBeenCalled();
      await expect(prepareGoogleUse(directoryOnly, "admin", "readwrite").prepare()).resolves.toMatchObject({
        bindingId: "binding-settings",
      });
    });

    it("never lets an admin grant reach another service's API", async () => {
      const { prepare, requestUse } = prepareGoogleUse(adminScopes("readwrite"), "drive", "readonly");

      await expect(prepare()).rejects.toThrow(/Google Drive read-only access was not granted/u);
      expect(requestUse).not.toHaveBeenCalled();
    });
  });

  it("backfills project use for an existing connection in the same project", async () => {
    const checkItemAccess = vi
      .fn()
      .mockRejectedValueOnce(new VaultAccessDeniedError())
      .mockResolvedValueOnce({ allowed: true, item: connectedGoogleItem() });
    const grantItem = vi.fn(async () => ({}));
    const service = createConnectionService({
      callbackUrl: "https://tenant.example.test/connections/google-workspace/callback",
      deliver: vi.fn(),
      store: {} as any,
      service: {
        checkItemAccess,
        getManagedItem: vi.fn(async () => ({
          ...connectedGoogleItem(),
          projectId: "project-1",
          metadata: {
            kind: "oauth-bundle",
            tags: ["google-workspace"],
            provenance: { provider: "google-workspace" },
          },
        })),
        listItemGrants: vi.fn(async () => []),
        grantItem,
        resolveForIntegration: vi.fn(async () =>
          serializeGoogleWorkspaceOAuthBundle({
            clientId: "client-id",
            clientSecret: "client-secret", // secret-scan-ok: fixture
            refreshToken: "refresh-token", // secret-scan-ok: fixture
            scopes: ["https://www.googleapis.com/auth/calendar"],
          }),
        ),
        requestUse: vi.fn(async () => ({
          status: "already-granted",
          binding: { id: "binding-1" },
        })),
      } as any,
    });

    await service.runtime.prepareUse({
      connectionRef: {
        source: "connection",
        provider: "player-one",
        adapter: "google-workspace",
        id: "google-account-1",
      },
      capability: "calendar",
      caller: {
        agentId: "flow:workspace:calendar",
        sessionKey: "flow-run:run-1",
        projectId: "project-1",
      },
    });

    expect(grantItem).toHaveBeenCalledWith(
      expect.objectContaining({ principalType: "operator", projectId: "project-1" }),
      {
        itemId: "google-account-1",
        principalType: "project",
        principalId: "project-1",
        projectId: "project-1",
        actions: ["discover", "use"],
      },
    );
  });

  it("does not expose a connection owned by another project", async () => {
    const grantItem = vi.fn();
    const service = createConnectionService({
      callbackUrl: "https://tenant.example.test/connections/google-workspace/callback",
      deliver: vi.fn(),
      store: {} as any,
      service: {
        checkItemAccess: vi.fn(async () => {
          throw new VaultAccessDeniedError();
        }),
        getManagedItem: vi.fn(async () => ({
          ...connectedGoogleItem(),
          projectId: "another-project",
          metadata: {
            kind: "oauth-bundle",
            tags: ["google-workspace"],
            provenance: { provider: "google-workspace" },
          },
        })),
        grantItem,
      } as any,
    });

    await expect(
      service.runtime.prepareUse({
        connectionRef: {
          source: "connection",
          provider: "player-one",
          adapter: "google-workspace",
          id: "google-account-1",
        },
        capability: "calendar",
        caller: {
          agentId: "flow:workspace:calendar",
          sessionKey: "flow-run:run-1",
          projectId: "project-1",
        },
      }),
    ).rejects.toBeInstanceOf(VaultAccessDeniedError);
    expect(grantItem).not.toHaveBeenCalled();
  });
});
