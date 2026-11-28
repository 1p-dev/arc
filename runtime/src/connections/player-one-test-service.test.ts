import { describe, expect, it, vi } from "vitest";
import { serializePlayerOneTestServiceOAuthBundle } from "./player-one-test-service-oauth.js";
import { createPlayerOneTestServiceConnectionAdapter } from "./player-one-test-service.js";
import { createConnectionService } from "./service.js";
import type { ConnectionOAuthIntent } from "./types.js";

const ENV = {
  PLAYER_ONE_TEST_CONNECTION_RECEIVER_URL: "http://127.0.0.1:19792",
} as NodeJS.ProcessEnv;
const CALLBACK = "https://tenant.example.test/oauth/player-one-test-service/callback";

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
      const processing = {
        ...intent,
        status: "processing" as const,
        processingUntil: now + leaseMs,
        updatedAt: now,
      };
      intents.set(id, processing);
      return processing;
    }),
    finish: vi.fn(
      (
        intent: ConnectionOAuthIntent,
        input: {
          status: "complete" | "failed" | "expired";
          now: number;
          accountHint?: string;
          errorCode?: string;
        },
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

function initialItem() {
  return {
    id: "test-client-1",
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
      title: "Player One OAuth test client",
      tags: ["player-one-test-service", "test-only"],
      aliases: [],
    },
  } as any;
}

describe("environment-gated Player One OAuth test connection", () => {
  it("is absent by default and appears only for the explicit loopback receiver", async () => {
    const disabled = createConnectionService({
      testCallbackUrl: CALLBACK,
      deliver: vi.fn(),
      env: {},
      store: {} as any,
      service: {} as any,
    });
    expect((await disabled.runtime.catalogue()).map((manifest) => manifest.id)).not.toContain(
      "player-one-test-service",
    );

    const enabled = createConnectionService({
      testCallbackUrl: CALLBACK,
      deliver: vi.fn(),
      env: ENV,
      store: {} as any,
      service: {} as any,
    });
    await expect(enabled.runtime.catalogue()).resolves.toEqual([
      expect.objectContaining({ id: "box" }),
      expect.objectContaining({ id: "custom-oauth" }),
      expect.objectContaining({ id: "dropbox" }),
      expect.objectContaining({ id: "google-workspace" }),
      expect.objectContaining({ id: "microsoft-365" }),
      expect.objectContaining({ id: "onedrive" }),
      expect.objectContaining({
        id: "player-one-test-service",
        setup: {
          steps: [
            expect.objectContaining({ id: "options", stage: "options" }),
            expect.objectContaining({ id: "credentials", stage: "credentials" }),
          ],
        },
      }),
    ]);
  });

  it("completes the normal client capture and OAuth callback path", async () => {
    const store = intentStore();
    let item = initialItem();
    let material = Buffer.from(
      JSON.stringify({
        clientId: "player-one-e2e-client",
        clientSecret: "player-one-e2e-secret", // secret-scan-ok: isolated fixture
      }),
      "utf8",
    );
    const grants: Array<Record<string, unknown>> = [];
    const deliver = vi.fn(async () => ({
      status: "queued" as const,
      deliveryId: "delivery-1",
    }));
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
        },
      })),
      getManagedItem: vi.fn(async () => item),
      grantItem: vi.fn(async (_context: unknown, input: Record<string, unknown>) => {
        const grant = {
          id: `grant-${grants.length + 1}`,
          effect: "allow",
          expiresAt: input.expiresAt,
          ...input,
        };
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
      replaceItem: vi.fn(
        async (_context: unknown, _itemId: string, input: { metadata: typeof item.metadata; material: Buffer }) => {
          material.fill(0);
          material = Buffer.from(input.material);
          item = {
            ...item,
            currentVersion: item.currentVersion + 1,
            metadata: input.metadata,
          };
          return item;
        },
      ),
    };
    const fetch = vi.fn(async (url: string) => {
      expect(url).toBe("http://127.0.0.1:19792/oauth/token");
      return new Response(
        JSON.stringify({
          access_token: "access-generation-1", // secret-scan-ok: isolated fixture
          refresh_token: "refresh-fixture", // secret-scan-ok: isolated fixture
          expires_in: 2,
          token_type: "Bearer",
          scope: "scheduler.read",
        }),
        { status: 200 },
      );
    });
    const adapter = createPlayerOneTestServiceConnectionAdapter({
      testCallbackUrl: CALLBACK,
      deliver,
      env: ENV,
      fetch: fetch as typeof globalThis.fetch,
      now: () => 1_000,
      stateToken: () => "a".repeat(43),
      store: store as any,
      service: service as any,
    });

    const started = await adapter.start({
      credentialRef: { source: "vault", provider: "player-one", id: item.id },
      options: { access: "readonly" },
      caller: {
        agentId: "main",
        projectId: "project-1",
        sessionKey: "agent:main:test-chat",
      },
    });
    expect(started).toEqual(
      expect.objectContaining({
        connectionId: "a".repeat(43),
        authorizationUrl: expect.stringContaining("http://127.0.0.1:19792/oauth/authorize"),
      }),
    );

    await expect(adapter.oauthCallback({ state: "a".repeat(43), code: "single-use-code" })).resolves.toEqual(
      expect.objectContaining({ statusCode: 200 }),
    );
    await expect(
      adapter.status({
        connectionId: "a".repeat(43),
        caller: {
          agentId: "main",
          projectId: "project-1",
          sessionKey: "agent:main:test-chat",
        },
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        status: "complete",
        connectionRef: {
          source: "connection",
          provider: "player-one",
          adapter: "player-one-test-service",
          id: item.id,
        },
      }),
    );
    expect(item.metadata).toEqual(
      expect.objectContaining({
        kind: "oauth-bundle",
        provenance: expect.objectContaining({ provider: "player-one-test-service" }),
      }),
    );
    expect(deliver).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:main:test-chat",
        input: expect.objectContaining({
          type: "connection-status",
          data: expect.objectContaining({
            connectionRef: expect.objectContaining({ adapter: "player-one-test-service" }),
          }),
        }),
      }),
    );
    material.fill(0);
  });

  it("projects the test capability into the exact private structured policy", async () => {
    const requestUse = vi.fn(async () => ({
      status: "already-granted" as const,
      binding: { id: "binding-test-1" },
    }));
    const service = createConnectionService({
      testCallbackUrl: CALLBACK,
      deliver: vi.fn(),
      env: ENV,
      store: {} as any,
      service: {
        checkItemAccess: vi.fn(async () => ({
          allowed: true,
          item: {
            id: "test-connection-1",
            projectId: "project-1",
            status: "active",
            kind: "oauth-bundle",
            tags: ["player-one-test-service"],
            provenance: { provider: "player-one-test-service" },
          },
        })),
        resolveForIntegration: vi.fn(async () =>
          serializePlayerOneTestServiceOAuthBundle(
            {
              clientId: "player-one-e2e-client",
              clientSecret: "player-one-e2e-secret", // secret-scan-ok: fixture
              refreshToken: "refresh-fixture", // secret-scan-ok: fixture
              scopes: ["scheduler.read"],
            },
            ENV,
          ),
        ),
        requestUse,
      } as any,
    });

    await expect(
      service.runtime.prepareUse({
        connectionRef: {
          source: "connection",
          provider: "player-one",
          adapter: "player-one-test-service",
          id: "test-connection-1",
        },
        capability: "scheduler",
        access: "readonly",
        caller: {
          agentId: "flow:workspace:test",
          projectId: "project-1",
          sessionKey: "flow-run:test",
        },
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        status: "ready",
        bindingId: "binding-test-1",
        consumer: "player-one-test-service",
      }),
    );
    expect(requestUse).toHaveBeenCalledWith(
      expect.objectContaining({ consumer: "player-one-test-service" }),
      expect.objectContaining({
        policy: {
          protocol: "http",
          transport: "structured",
          scheme: "http",
          host: "127.0.0.1",
          port: 19792,
          methods: ["GET", "HEAD"],
          pathPrefixes: ["/api/v1/"],
          injection: { type: "bearer" },
          envAliases: [],
          allowPrivateNetwork: true,
          allowSameOriginRedirects: false,
          maxRequestBytes: 1024 * 1024,
          maxResponseBytes: 1024 * 1024,
          responseMode: "full",
        },
        limits: { maxConcurrentRequests: 1 },
      }),
    );
  });
});
