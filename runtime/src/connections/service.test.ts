import { describe, expect, it, vi } from "vitest";
import { isThrownPlatformRefusal } from "../agents/tools/tool-refusal.js";
import {
  configureFlowConnectionRuntime,
  dryOpenFlowVaultBindings,
  setFlowArtifactRuntimeDependenciesForTests,
} from "../flowdown/runtime/artifact-runner.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import { VaultAccessDeniedError } from "../vault/service.js";
import { googleWorkspaceScopes, normalizeGoogleWorkspaceOptions } from "./google-workspace-config.js";
import { GoogleWorkspaceAccessTokenProjector, serializeGoogleWorkspaceOAuthBundle } from "./google-workspace-oauth.js";
import { connectionOwnerAgentId } from "./owner-agent.js";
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
      expect.objectContaining({ id: "custom-oauth" }),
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

  it("gives every built-in provider what it gives, its group and its terms", async () => {
    const service = createConnectionService({
      callbackUrl: "https://tenant.example.test/connections/google-workspace/callback",
      deliver: vi.fn(),
      store: {} as any,
      service: {} as any,
    });
    const manifests = await service.runtime.catalogue();
    for (const manifest of manifests) {
      if (manifest.id === "custom-oauth") {
        expect(manifest.presentation?.group).toBe("accounts");
        continue;
      }
      expect(manifest.presentation?.gives.length, manifest.id).toBeGreaterThan(0);
      expect(manifest.presentation?.termsUrl, manifest.id).toMatch(/^https:/);
    }
    const gives = (id: string) => manifests.find((manifest) => manifest.id === id)?.presentation?.gives;
    expect(gives("dropbox")).toEqual(["storage"]);
    expect(gives("google-workspace")).toEqual(expect.arrayContaining(["email", "storage"]));
  });

  it("lets an adapter from an extension bring its own presentation", async () => {
    const presentation = {
      group: "storage" as const,
      gives: ["storage" as const],
      iconUrl: "https://example.test/i.png",
    };
    const service = createConnectionService({
      callbackUrl: "https://tenant.example.test/connections/google-workspace/callback",
      deliver: vi.fn(),
      store: {} as any,
      service: {} as any,
      additionalAdapters: [
        {
          id: "acme",
          manifest: { id: "acme", label: "Acme", presentation },
          acceptsConnectionItem: () => false,
        } as any,
      ],
    });
    const manifests = await service.runtime.catalogue();
    expect(manifests.find((manifest) => manifest.id === "acme")?.presentation).toEqual(presentation);
  });

  it("lists what is connected across adapters, with no secrets, as a project may see it", async () => {
    const item = (id: string, projectId: string | undefined, tags: string[], accountHint?: string) => ({
      id,
      projectId,
      status: "active",
      currentVersion: 2,
      updatedAt: 7,
      metadata: { kind: "oauth-bundle", tags, provenance: { provider: tags[0], accountHint } },
    });
    const listItems = vi.fn(async () => [
      item("dropbox-1", DEFAULT_PROJECT_ID, ["dropbox", "cloud-drive", "oauth-client"], "me@example.com"),
      item("dropbox-2", "other-project", ["dropbox", "cloud-drive"], "other@example.com"),
      item("unrelated", DEFAULT_PROJECT_ID, ["something-else"]),
    ]);
    const service = createConnectionService({
      callbackUrl: "https://tenant.example.test/connections/google-workspace/callback",
      deliver: vi.fn(),
      store: {} as any,
      service: { listItems } as any,
      additionalAdapters: [],
    });
    const accounts = await service.runtime.list({ projectId: "project-1" });
    // A named project's connection stays with it; the Default project's are instance-wide.
    expect(accounts).toEqual([
      {
        adapter: "dropbox",
        label: "Dropbox",
        connectionRef: { source: "connection", provider: "player-one", adapter: "dropbox", id: "dropbox-1" },
        accountEmail: "me@example.com",
        projectId: DEFAULT_PROJECT_ID,
        enabled: true,
        gives: ["storage"],
        // What request and use take for it. Folder sync is the gateway's own, so `files` is not one.
        capabilities: [
          { id: "api", label: "Dropbox API" },
          { id: "content", label: "Dropbox content API" },
        ],
        connectedAt: 7,
      },
    ]);
    // Without a project, the page sees every project's.
    await expect(service.runtime.list()).resolves.toHaveLength(2);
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

  describe("YouTube (read-only)", () => {
    const YOUTUBE_READONLY = "https://www.googleapis.com/auth/youtube.readonly";

    it("binds YouTube read-only on youtube.googleapis.com under /youtube/v3/ with GET and HEAD only", async () => {
      const { prepare, requestUse } = prepareGoogleUse([YOUTUBE_READONLY], "youtube", "readonly");

      await expect(prepare()).resolves.toMatchObject({
        bindingId: "binding-settings",
        purpose: "use YouTube read-only through a connected runtime",
      });
      expect(requestUse).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          policy: expect.objectContaining({
            host: "youtube.googleapis.com",
            pathPrefixes: ["/youtube/v3/"],
            methods: ["GET", "HEAD"],
          }),
        }),
      );
    });

    it("refuses readwrite use of YouTube even when youtube.readonly is granted", async () => {
      const { prepare, requestUse } = prepareGoogleUse([YOUTUBE_READONLY], "youtube", "readwrite");

      await expect(prepare()).rejects.toMatchObject({
        code: "missing_capability",
        message: expect.stringMatching(/YouTube supports read-only access only/u),
      });
      expect(requestUse).not.toHaveBeenCalled();
    });

    it("refuses YouTube read-only when the connection does not hold youtube.readonly", async () => {
      const { prepare, requestUse } = prepareGoogleUse(
        ["https://www.googleapis.com/auth/calendar"],
        "youtube",
        "readonly",
      );

      await expect(prepare()).rejects.toThrow(/YouTube read-only access was not granted/u);
      expect(requestUse).not.toHaveBeenCalled();
    });

    it("calls YouTube Data API v3 through connections request with GET only and lists youtube as callable", async () => {
      const calls: Array<{ url: string; method?: string; auth?: string | null }> = [];
      const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const href = textFromUnknown(url);
        if (href.startsWith("https://oauth2.googleapis.com/")) {
          return new Response(JSON.stringify({ access_token: "yt-short-lived", expires_in: 3600 }), { status: 200 }); // secret-scan-ok: fixture
        }
        calls.push({ url: href, method: init?.method, auth: new Headers(init?.headers).get("authorization") });
        return new Response(JSON.stringify({ items: [{ id: "sub-1" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      });
      const service = createConnectionService({
        callbackUrl: "https://tenant.example.test/connections/google-workspace/callback",
        deliver: vi.fn(),
        store: {} as any,
        fetch: fetch as unknown as typeof globalThis.fetch,
        service: {
          listItems: vi.fn(async () => [
            {
              id: "google-account-1",
              projectId: DEFAULT_PROJECT_ID,
              status: "active",
              currentVersion: 1,
              updatedAt: 7,
              metadata: {
                kind: "oauth-bundle",
                tags: ["google-workspace"],
                provenance: { provider: "google-workspace", accountHint: "me@example.test" }, // pii-ok: reserved test domain
              },
            },
          ]),
          checkItemAccess: vi.fn(async () => ({ allowed: true, item: connectedGoogleItem() })),
          getManagedItem: vi.fn(async () => ({ ...connectedGoogleItem(), currentVersion: 1 })),
          resolveForIntegration: vi.fn(async () =>
            serializeGoogleWorkspaceOAuthBundle({
              clientId: "client-id",
              clientSecret: "client-secret", // secret-scan-ok: fixture
              refreshToken: "refresh-token", // secret-scan-ok: fixture
              scopes: [YOUTUBE_READONLY],
            }),
          ),
        } as any,
      });

      const listed = await service.runtime.list();
      expect(listed[0]?.capabilities).toContainEqual({ id: "youtube", label: "YouTube" });

      const connectionRef = {
        source: "connection" as const,
        provider: "player-one" as const,
        adapter: "google-workspace",
        id: "google-account-1",
      };
      const caller = { agentId: "main", sessionKey: "agent:main:chat-1", projectId: "project-1" };
      // Omitting access defaults YouTube to read-only.
      const answer = await service.runtime.request({
        connectionRef,
        capability: "youtube",
        method: "GET",
        path: "/youtube/v3/subscriptions",
        query: { part: "snippet", mine: "true" },
        caller,
      });
      expect(answer.status).toBe(200);
      expect(JSON.parse(answer.body ?? "{}")).toEqual({ items: [{ id: "sub-1" }] });
      expect(calls).toEqual([
        {
          url: "https://youtube.googleapis.com/youtube/v3/subscriptions?part=snippet&mine=true",
          method: "GET",
          auth: "Bearer yt-short-lived",
        },
      ]);

      await expect(
        service.runtime.request({
          connectionRef,
          capability: "youtube",
          method: "POST",
          path: "/youtube/v3/playlists",
          body: "{}",
          caller,
        }),
      ).rejects.toMatchObject({ code: "invalid_request" });
      await expect(
        service.runtime.request({
          connectionRef,
          capability: "youtube",
          access: "readwrite",
          method: "POST",
          path: "/youtube/v3/playlists",
          body: "{}",
          caller,
        }),
      ).rejects.toMatchObject({ code: "missing_capability" });
    });
  });

  it("refuses a flow principal with no Vault grant in the connection's own project, and writes no grant", async () => {
    const connectionRef = {
      source: "connection" as const,
      provider: "player-one" as const,
      adapter: "google-workspace",
      id: "google-account-1",
    };
    const caller = {
      agentId: "flow:workspace:calendar",
      sessionKey: "flow-run:run-1",
      projectId: "project-1",
    };

    for (const checkItemAccess of [
      vi.fn(async () => {
        throw new VaultAccessDeniedError("not_visible");
      }),
      vi.fn(async () => ({ allowed: false as const, item: connectedGoogleItem() })),
    ]) {
      const getManagedItem = vi.fn();
      const grantItem = vi.fn();
      const resolveForIntegration = vi.fn();
      const requestUse = vi.fn();
      const service = createConnectionService({
        callbackUrl: "https://tenant.example.test/connections/google-workspace/callback",
        deliver: vi.fn(),
        store: {} as any,
        service: {
          checkItemAccess,
          getManagedItem,
          grantItem,
          resolveForIntegration,
          requestUse,
        } as any,
      });

      const useError = await service.runtime.prepareUse({ connectionRef, capability: "calendar", caller }).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(useError).toBeInstanceOf(VaultAccessDeniedError);
      expect((useError as VaultAccessDeniedError).reason).toBeTruthy();

      const requestError = await service.runtime
        .request({
          connectionRef,
          capability: "calendar",
          method: "GET",
          path: "/calendar/v3/users/me/calendarList",
          caller,
        })
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(requestError).toBeInstanceOf(VaultAccessDeniedError);
      expect((requestError as VaultAccessDeniedError).reason).toBeTruthy();

      expect(getManagedItem).not.toHaveBeenCalled();
      expect(grantItem).not.toHaveBeenCalled();
      expect(resolveForIntegration).not.toHaveBeenCalled();
      expect(requestUse).not.toHaveBeenCalled();
    }
  });

  it("lets a flow principal use a connection once Vault has granted it", async () => {
    const grantItem = vi.fn();
    const requestUse = vi.fn(async () => ({
      status: "already-granted" as const,
      binding: { id: "binding-1" },
    }));
    const service = createConnectionService({
      callbackUrl: "https://tenant.example.test/connections/google-workspace/callback",
      deliver: vi.fn(),
      store: {} as any,
      service: {
        checkItemAccess: vi.fn(async () => ({ allowed: true, item: connectedGoogleItem() })),
        grantItem,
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
        capability: "calendar",
        caller: {
          agentId: "flow:workspace:calendar",
          sessionKey: "flow-run:run-1",
          projectId: "project-1",
        },
      }),
    ).resolves.toMatchObject({ status: "ready", bindingId: "binding-1" });
    expect(grantItem).not.toHaveBeenCalled();
    expect(requestUse).toHaveBeenCalledTimes(1);
  });

  it("holds flow credential acceptance at pending_approval until Vault grants the flow principal", async () => {
    const grantItem = vi.fn();
    const requestUse = vi.fn();
    const openUseSession = vi.fn();
    const service = createConnectionService({
      callbackUrl: "https://tenant.example.test/connections/google-workspace/callback",
      deliver: vi.fn(),
      store: {} as any,
      service: {
        checkItemAccess: vi.fn(async () => {
          throw new VaultAccessDeniedError("not_visible");
        }),
        getManagedItem: vi.fn(async () => ({
          ...connectedGoogleItem(),
          projectId: "project-1",
          metadata: {
            kind: "oauth-bundle",
            tags: ["google-workspace"],
            provenance: { provider: "google-workspace" },
          },
        })),
        grantItem,
        requestUse,
      } as any,
    });

    configureFlowConnectionRuntime(service.runtime);
    setFlowArtifactRuntimeDependenciesForTests({
      platform: "linux",
      installationProfile: "vault-native",
      resolveRuntimeIdentity: () => ({ runtimeIdentity: "runtime:flow-probe", runtimeUid: 20001 }),
      getService: async () => ({ openUseSession, releaseUseSession: vi.fn() }) as any,
      broker: { register: vi.fn(), revoke: vi.fn(async () => 0) } as any,
    });
    try {
      const outcomes = await dryOpenFlowVaultBindings({
        workspaceId: "workspace-1",
        flowName: "calendar-sync",
        projectId: "project-1",
        attemptId: "attempt-1",
        definitions: [
          {
            name: "calendar",
            connectionRef: {
              source: "connection",
              provider: "player-one",
              adapter: "google-workspace",
              id: "google-account-1",
            },
            capability: "calendar",
            access: "readonly",
          },
        ],
      });
      expect(outcomes).toEqual([
        expect.objectContaining({
          name: "calendar",
          status: "pending_approval",
          reason: "not_visible",
        }),
      ]);
      expect(grantItem).not.toHaveBeenCalled();
      expect(requestUse).not.toHaveBeenCalled();
      expect(openUseSession).not.toHaveBeenCalled();
    } finally {
      configureFlowConnectionRuntime(undefined);
      setFlowArtifactRuntimeDependenciesForTests(null);
    }
  });

  it("says a Google sign-in that Google revoked needs reconnecting, before a use is prepared or a call made", async () => {
    const requestUse = vi.fn();
    const fetch = vi.fn(
      async (_url: string | URL | Request) => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 }),
    );
    const service = createConnectionService({
      callbackUrl: "https://tenant.example.test/connections/google-workspace/callback",
      deliver: vi.fn(),
      store: {} as any,
      fetch: fetch as unknown as typeof globalThis.fetch,
      service: {
        checkItemAccess: vi.fn(async () => ({ allowed: true, item: connectedGoogleItem() })),
        getManagedItem: vi.fn(async () => ({ ...connectedGoogleItem(), currentVersion: 1 })),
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
    const connectionRef = {
      source: "connection" as const,
      provider: "player-one" as const,
      adapter: "google-workspace",
      id: "google-account-1",
    };
    const caller = { agentId: "main", sessionKey: "agent:main:chat-1", projectId: "project-1" };
    const revoked = { name: "ConnectionFailure", code: "needs_reconnect", adapter: "google-workspace" };

    await expect(service.runtime.prepareUse({ connectionRef, capability: "calendar", caller })).rejects.toMatchObject(
      revoked,
    );
    await expect(
      service.runtime.request({
        connectionRef,
        capability: "calendar",
        method: "GET",
        path: "/calendar/v3/users/me/calendarList",
        caller,
      }),
    ).rejects.toMatchObject(revoked);
    expect(requestUse).not.toHaveBeenCalled();
    // Only Google's token endpoint was asked: no call reached the API with a dead sign-in.
    expect(fetch.mock.calls.every(([url]) => textFromUnknown(url).startsWith("https://oauth2.googleapis.com/"))).toBe(
      true,
    );
  });

  /** A Vault that refuses the caller until a grant is written, over a Google connection in project-1. */
  function refusingVault() {
    const grantItem = vi.fn(async () => ({}));
    const checkItemAccess = vi.fn(async () => {
      if (grantItem.mock.calls.length === 0) {
        throw new VaultAccessDeniedError();
      }
      return { allowed: true, item: connectedGoogleItem() };
    });
    const vault = {
      checkItemAccess,
      getManagedItem: vi.fn(async () => ({
        ...connectedGoogleItem(),
        projectId: "project-1",
        metadata: { kind: "oauth-bundle", tags: ["google-workspace"], provenance: { provider: "google-workspace" } },
      })),
      grantItem,
      resolveForIntegration: vi.fn(async () =>
        serializeGoogleWorkspaceOAuthBundle({
          clientId: "client-id",
          clientSecret: "client-secret", // secret-scan-ok: fixture
          refreshToken: "refresh-token", // secret-scan-ok: fixture
          scopes: ["https://www.googleapis.com/auth/calendar"],
        }),
      ),
      requestUse: vi.fn(async () => ({ status: "already-granted", binding: { id: "binding-1" } })),
    };
    const service = createConnectionService({
      callbackUrl: "https://tenant.example.test/connections/google-workspace/callback",
      deliver: vi.fn(),
      store: {} as any,
      service: vault as any,
    });
    const use = (agentId: string) =>
      service.runtime.prepareUse({
        connectionRef: {
          source: "connection",
          provider: "player-one",
          adapter: "google-workspace",
          id: "google-account-1",
        },
        capability: "calendar",
        caller: { agentId, sessionKey: `agent:${agentId}:chat-1`, projectId: "project-1" },
      });
    return { use, grantItem, vault };
  }

  it("gives the installation's owner agent use of a connection in its project, as the owner and not the project", async () => {
    const { use, grantItem } = refusingVault();
    await use(connectionOwnerAgentId());

    expect(grantItem).toHaveBeenCalledWith(
      expect.objectContaining({ principalType: "operator", projectId: "project-1" }),
      { itemId: "google-account-1", principalType: "main-agent", projectId: "project-1", actions: ["discover", "use"] },
    );
  });

  it("refuses a worker agent that Vault has given nothing, in the connection's own project, and writes it no grant", async () => {
    const { use, grantItem, vault } = refusingVault();

    await expect(use("worker")).rejects.toBeInstanceOf(VaultAccessDeniedError);
    expect(grantItem).not.toHaveBeenCalled();
    expect(vault.requestUse).not.toHaveBeenCalled();
  });

  it("lets a worker agent use a connection once Vault has given it one of its own", async () => {
    const { use, grantItem, vault } = refusingVault();
    vault.checkItemAccess.mockImplementation(async () => ({ allowed: true, item: connectedGoogleItem() }));

    await expect(use("worker")).resolves.toMatchObject({ status: "ready", bindingId: "binding-1" });
    expect(grantItem).not.toHaveBeenCalled();
  });

  it("does not expose a connection owned by another project", async () => {
    const getManagedItem = vi.fn(async () => ({
      ...connectedGoogleItem(),
      projectId: "another-project",
      metadata: {
        kind: "oauth-bundle",
        tags: ["google-workspace"],
        provenance: { provider: "google-workspace" },
      },
    }));
    const grantItem = vi.fn();
    const service = createConnectionService({
      callbackUrl: "https://tenant.example.test/connections/google-workspace/callback",
      deliver: vi.fn(),
      store: {} as any,
      service: {
        checkItemAccess: vi.fn(async () => {
          throw new VaultAccessDeniedError();
        }),
        getManagedItem,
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
          agentId: connectionOwnerAgentId(),
          sessionKey: "agent:main:chat-1",
          projectId: "project-1",
        },
      }),
    ).rejects.toBeInstanceOf(VaultAccessDeniedError);
    expect(getManagedItem).toHaveBeenCalledTimes(1);
    expect(grantItem).not.toHaveBeenCalled();
  });

  describe("refuse before writing owner grant (T-1210)", () => {
    const GOOGLE_REF = {
      source: "connection" as const,
      provider: "player-one" as const,
      adapter: "google-workspace",
      id: "google-account-1",
    };

    function googleOwnerService(input: { scopes: string[]; alreadyGranted?: boolean; tokenResponse?: () => Response }) {
      let granted = input.alreadyGranted === true;
      const grantItem = vi.fn(async () => {
        granted = true;
        return { id: "grant-1" };
      });
      const checkItemAccess = vi.fn(async () => {
        if (!granted) {
          throw new VaultAccessDeniedError();
        }
        return {
          allowed: true as const,
          item: { ...connectedGoogleItem(), projectId: "project-1", currentVersion: 1 },
        };
      });
      const getManagedItem = vi.fn(async () => ({
        ...connectedGoogleItem(),
        projectId: "project-1",
        currentVersion: 1,
        metadata: {
          kind: "oauth-bundle",
          tags: ["google-workspace"],
          provenance: { provider: "google-workspace" },
        },
      }));
      const resolveForIntegration = vi.fn(async () =>
        serializeGoogleWorkspaceOAuthBundle({
          clientId: "client-id",
          clientSecret: "client-secret", // secret-scan-ok: fixture
          refreshToken: "refresh-token", // secret-scan-ok: fixture
          scopes: input.scopes,
        }),
      );
      const requestUse = vi.fn(async () => ({ status: "already-granted" as const, binding: { id: "binding-1" } }));
      const fetch = vi.fn(async (url: string | URL | Request) => {
        const href = textFromUnknown(url);
        if (href.startsWith("https://oauth2.googleapis.com/")) {
          return (
            input.tokenResponse?.() ??
            new Response(JSON.stringify({ access_token: "short-lived-token", expires_in: 3600 }), { status: 200 }) // secret-scan-ok: fixture
          );
        }
        return new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      });
      const service = createConnectionService({
        callbackUrl: "https://tenant.example.test/connections/google-workspace/callback",
        deliver: vi.fn(),
        store: {} as any,
        fetch: fetch as unknown as typeof globalThis.fetch,
        service: {
          checkItemAccess,
          getManagedItem,
          grantItem,
          resolveForIntegration,
          requestUse,
        } as any,
      });
      return { service, grantItem, checkItemAccess, getManagedItem, resolveForIntegration, requestUse, fetch };
    }

    it("refuses a Google capability outside granted scopes for an owner without a grant, leaving zero grants", async () => {
      const { service, grantItem, requestUse } = googleOwnerService({
        scopes: ["https://www.googleapis.com/auth/calendar"],
      });
      const ownerCaller = {
        agentId: connectionOwnerAgentId(),
        projectId: "project-1",
        sessionKey: "agent:main:chat-1",
      };

      const useError = await service.runtime
        .prepareUse({ connectionRef: GOOGLE_REF, capability: "gmail", access: "readonly", caller: ownerCaller })
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(isThrownPlatformRefusal(useError)).toBe(true);
      expect((useError as Error).message).toMatch(/Gmail read-only access was not granted/u);

      const requestError = await service.runtime
        .request({
          connectionRef: GOOGLE_REF,
          capability: "gmail",
          access: "readonly",
          method: "GET",
          path: "/gmail/v1/users/me/messages",
          caller: ownerCaller,
        })
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(isThrownPlatformRefusal(requestError)).toBe(true);
      expect((requestError as Error).message).toMatch(/Gmail read-only access was not granted/u);

      expect(grantItem).not.toHaveBeenCalled();
      expect(requestUse).not.toHaveBeenCalled();
    });

    it("refuses Google readwrite beyond granted readonly scopes for an owner without a grant, leaving zero grants", async () => {
      const { service, grantItem, requestUse } = googleOwnerService({
        scopes: ["https://www.googleapis.com/auth/calendar.readonly"],
      });
      const ownerCaller = {
        agentId: connectionOwnerAgentId(),
        projectId: "project-1",
        sessionKey: "agent:main:chat-1",
      };

      const useError = await service.runtime
        .prepareUse({ connectionRef: GOOGLE_REF, capability: "calendar", access: "readwrite", caller: ownerCaller })
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(isThrownPlatformRefusal(useError)).toBe(true);
      expect((useError as Error).message).toMatch(/Google Calendar read\/write access was not granted/u);

      const requestError = await service.runtime
        .request({
          connectionRef: GOOGLE_REF,
          capability: "calendar",
          access: "readwrite",
          method: "POST",
          path: "/calendar/v3/calendars/primary/events",
          body: "{}",
          caller: ownerCaller,
        })
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(isThrownPlatformRefusal(requestError)).toBe(true);
      expect((requestError as Error).message).toMatch(/Google Calendar read\/write access was not granted/u);

      expect(grantItem).not.toHaveBeenCalled();
      expect(requestUse).not.toHaveBeenCalled();
    });

    it("refuses a revoked Google sign-in during checkUsable for an owner without a grant, leaving zero grants", async () => {
      const { service, grantItem, requestUse } = googleOwnerService({
        scopes: ["https://www.googleapis.com/auth/calendar"],
        tokenResponse: () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 }),
      });
      const ownerCaller = {
        agentId: connectionOwnerAgentId(),
        projectId: "project-1",
        sessionKey: "agent:main:chat-1",
      };
      const revoked = { name: "ConnectionFailure", code: "needs_reconnect", adapter: "google-workspace" };

      await expect(
        service.runtime.prepareUse({ connectionRef: GOOGLE_REF, capability: "calendar", caller: ownerCaller }),
      ).rejects.toMatchObject(revoked);
      await expect(
        service.runtime.request({
          connectionRef: GOOGLE_REF,
          capability: "calendar",
          method: "GET",
          path: "/calendar/v3/users/me/calendarList",
          caller: ownerCaller,
        }),
      ).rejects.toMatchObject(revoked);

      expect(grantItem).not.toHaveBeenCalled();
      expect(requestUse).not.toHaveBeenCalled();
    });

    it("writes exactly one grant and succeeds on an allowed Google use and request for an owner without a grant", async () => {
      const ownerCaller = {
        agentId: connectionOwnerAgentId(),
        projectId: "project-1",
        sessionKey: "agent:main:chat-1",
      };

      const forUse = googleOwnerService({ scopes: ["https://www.googleapis.com/auth/calendar"] });
      await expect(
        forUse.service.runtime.prepareUse({
          connectionRef: GOOGLE_REF,
          capability: "calendar",
          access: "readonly",
          caller: ownerCaller,
        }),
      ).resolves.toMatchObject({ status: "ready", bindingId: "binding-1", consumer: "google-workspace" });
      expect(forUse.grantItem).toHaveBeenCalledTimes(1);
      expect(forUse.requestUse).toHaveBeenCalledTimes(1);

      const forRequest = googleOwnerService({ scopes: ["https://www.googleapis.com/auth/calendar"] });
      const response = await forRequest.service.runtime.request({
        connectionRef: GOOGLE_REF,
        capability: "calendar",
        access: "readonly",
        method: "GET",
        path: "/calendar/v3/users/me/calendarList",
        caller: ownerCaller,
      });
      expect(response.status).toBe(200);
      expect(forRequest.grantItem).toHaveBeenCalledTimes(1);
    });

    it("returns VaultAccessDeniedError with zero grants and zero material reads for cross-project or non-owner callers", async () => {
      const { service, grantItem, resolveForIntegration, requestUse } = googleOwnerService({
        scopes: ["https://www.googleapis.com/auth/calendar"],
      });
      const otherProjectOwner = {
        agentId: connectionOwnerAgentId(),
        projectId: "other-project",
        sessionKey: "agent:main:chat-1",
      };
      const nonOwnerWorker = {
        agentId: "worker",
        projectId: "project-1",
        sessionKey: "agent:worker:chat-1",
      };

      for (const caller of [otherProjectOwner, nonOwnerWorker]) {
        for (const capability of ["gmail", "calendar"]) {
          await expect(
            service.runtime.prepareUse({ connectionRef: GOOGLE_REF, capability, caller }),
          ).rejects.toBeInstanceOf(VaultAccessDeniedError);
          await expect(
            service.runtime.request({
              connectionRef: GOOGLE_REF,
              capability,
              method: "GET",
              path: "/calendar/v3/users/me/calendarList",
              caller,
            }),
          ).rejects.toBeInstanceOf(VaultAccessDeniedError);
        }
      }

      expect(grantItem).not.toHaveBeenCalled();
      expect(resolveForIntegration).not.toHaveBeenCalled();
      expect(requestUse).not.toHaveBeenCalled();
    });

    it("runs validateItemUse, useForItem, checkUsable, and authorizeUse once on already-granted and owner-without-grant paths", async () => {
      const customRef = {
        source: "connection" as const,
        provider: "player-one" as const,
        adapter: "counting-adapter",
        id: "counting-item-1",
      };
      const itemView = {
        id: customRef.id,
        projectId: "project-1",
        status: "active",
        kind: "oauth-bundle",
        tags: ["counting-adapter"],
        currentVersion: 1,
        provenance: { provider: "counting-adapter" },
      };
      const spec = {
        consumer: "counting-adapter",
        purpose: "use counting test adapter",
        policy: {
          protocol: "http" as const,
          transport: "proxy" as const,
          scheme: "https" as const,
          host: "api.example.test",
          port: 443,
          methods: ["GET"] as const,
          pathPrefixes: ["/v1/"],
          injection: { type: "bearer" as const },
          envAliases: ["COUNTING_TOKEN"],
          allowPrivateNetwork: false,
          allowSameOriginRedirects: false,
          maxRequestBytes: 1024,
          maxResponseBytes: 1024,
          responseMode: "full" as const,
        },
        limits: { maxConcurrentRequests: 1 },
      };
      const ownerCaller = {
        agentId: connectionOwnerAgentId(),
        projectId: "project-1",
        sessionKey: "agent:main:chat-1",
      };

      const runWith = (alreadyGranted: boolean) => {
        const order: string[] = [];
        let granted = alreadyGranted;
        const validateItemUse = vi.fn(() => {
          order.push("validateItemUse");
        });
        const useForItem = vi.fn(async () => {
          order.push("useForItem");
          return spec;
        });
        const checkUsable = vi.fn(async () => {
          order.push("checkUsable");
        });
        const authorizeUse = vi.fn(async () => {
          order.push("authorizeUse");
        });
        const grantItem = vi.fn(async () => {
          order.push("grantItem");
          granted = true;
          return { id: "grant-1" };
        });
        const checkItemAccess = vi.fn(async () => {
          if (!granted) {
            throw new VaultAccessDeniedError();
          }
          return { allowed: true as const, item: itemView };
        });
        const getManagedItem = vi.fn(async () => ({
          id: itemView.id,
          projectId: itemView.projectId,
          status: itemView.status,
          currentVersion: itemView.currentVersion,
          metadata: { kind: itemView.kind, tags: itemView.tags, provenance: itemView.provenance },
        }));
        const requestUse = vi.fn(async () => ({
          status: "already-granted" as const,
          binding: { id: "binding-count" },
        }));
        const service = createConnectionService({
          callbackUrl: "https://tenant.example.test/connections/google-workspace/callback",
          deliver: vi.fn(),
          store: {} as any,
          fetch: vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as any,
          service: { checkItemAccess, getManagedItem, grantItem, requestUse } as any,
          additionalAdapters: [
            {
              id: "counting-adapter",
              manifest: {
                id: "counting-adapter",
                label: "Counting Adapter",
                description: "Test adapter",
                auth: { kind: "oauth2" },
                setup: { steps: [] },
                capabilities: [{ id: "api", label: "API", description: "API", access: ["readonly"] }],
                defaults: { maxConcurrentRequests: 1 },
              },
              acceptsConnectionItem: () => true,
              use: () => spec,
              validateItemUse,
              useForItem,
              checkUsable,
              authorizeUse,
              requestToken: async () => "counting-token", // secret-scan-ok: fixture
            } as any,
          ],
        });
        return { service, order, validateItemUse, useForItem, checkUsable, authorizeUse, grantItem };
      };

      // Already-granted path: every check runs once, never twice, and grantItem is never called.
      const grantedUse = runWith(true);
      await expect(
        grantedUse.service.runtime.prepareUse({ connectionRef: customRef, capability: "api", caller: ownerCaller }),
      ).resolves.toMatchObject({ status: "ready", bindingId: "binding-count" });
      expect(grantedUse.validateItemUse).toHaveBeenCalledTimes(1);
      expect(grantedUse.useForItem).toHaveBeenCalledTimes(1);
      expect(grantedUse.checkUsable).toHaveBeenCalledTimes(1);
      expect(grantedUse.authorizeUse).toHaveBeenCalledTimes(1);
      expect(grantedUse.grantItem).not.toHaveBeenCalled();
      expect(grantedUse.order).toEqual(["validateItemUse", "useForItem", "checkUsable", "authorizeUse"]);

      const grantedRequest = runWith(true);
      const grantedRes = await grantedRequest.service.runtime.request({
        connectionRef: customRef,
        capability: "api",
        method: "GET",
        path: "/v1/items",
        caller: ownerCaller,
      });
      expect(grantedRes.status).toBe(200);
      expect(grantedRequest.validateItemUse).toHaveBeenCalledTimes(1);
      expect(grantedRequest.useForItem).toHaveBeenCalledTimes(1);
      expect(grantedRequest.checkUsable).toHaveBeenCalledTimes(1);
      expect(grantedRequest.authorizeUse).toHaveBeenCalledTimes(1);
      expect(grantedRequest.grantItem).not.toHaveBeenCalled();

      // Owner-without-grant path: every check runs once BEFORE grantItem, then grantItem runs once.
      const ungrantedUse = runWith(false);
      await expect(
        ungrantedUse.service.runtime.prepareUse({ connectionRef: customRef, capability: "api", caller: ownerCaller }),
      ).resolves.toMatchObject({ status: "ready", bindingId: "binding-count" });
      expect(ungrantedUse.validateItemUse).toHaveBeenCalledTimes(1);
      expect(ungrantedUse.useForItem).toHaveBeenCalledTimes(1);
      expect(ungrantedUse.checkUsable).toHaveBeenCalledTimes(1);
      expect(ungrantedUse.authorizeUse).toHaveBeenCalledTimes(1);
      expect(ungrantedUse.grantItem).toHaveBeenCalledTimes(1);
      expect(ungrantedUse.order).toEqual(["validateItemUse", "useForItem", "checkUsable", "authorizeUse", "grantItem"]);
    });

    it("throws VaultAccessDeniedError when post-grant checkItemAccess still denies use", async () => {
      const grantItem = vi.fn(async () => ({ id: "grant-1" }));
      const checkItemAccess = vi
        .fn()
        .mockRejectedValueOnce(new VaultAccessDeniedError())
        .mockResolvedValueOnce({ allowed: false as const, item: { ...connectedGoogleItem(), projectId: "project-1" } });
      const requestUse = vi.fn();
      const service = createConnectionService({
        callbackUrl: "https://tenant.example.test/connections/google-workspace/callback",
        deliver: vi.fn(),
        store: {} as any,
        fetch: vi.fn(
          async () =>
            new Response(JSON.stringify({ access_token: "short-lived-token", expires_in: 3600 }), { status: 200 }), // secret-scan-ok: fixture
        ) as any,
        service: {
          checkItemAccess,
          getManagedItem: vi.fn(async () => ({
            ...connectedGoogleItem(),
            projectId: "project-1",
            currentVersion: 1,
            metadata: {
              kind: "oauth-bundle",
              tags: ["google-workspace"],
              provenance: { provider: "google-workspace" },
            },
          })),
          grantItem,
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
          connectionRef: GOOGLE_REF,
          capability: "calendar",
          access: "readonly",
          caller: { agentId: connectionOwnerAgentId(), projectId: "project-1", sessionKey: "agent:main:chat-1" },
        }),
      ).rejects.toBeInstanceOf(VaultAccessDeniedError);
      expect(grantItem).toHaveBeenCalledTimes(1);
      expect(checkItemAccess).toHaveBeenCalledTimes(2);
      expect(requestUse).not.toHaveBeenCalled();
    });
  });
});
