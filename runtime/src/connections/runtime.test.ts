import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveConnectionRemoteFs } from "../workspaces/cloud-drive-bridge.js";
import { buildCloudDriveSetupSessionKey } from "../workspaces/cloud-drive-setup.js";
import { resetWorkspaceConnectionRuntimeForTests } from "../workspaces/connection-runtime-store.js";
import {
  CONNECTIONS_PAGE_SESSION,
  clearGatewayConnectionRuntime,
  getGatewayConnectionRuntime,
  initializeGatewayConnectionService,
} from "./runtime.js";
import type { ConnectionService } from "./service.js";
import type { ConnectionRuntime } from "./types.js";

// `satisfies` rather than a `: ConnectionRuntime` annotation. The annotation
// makes every member a METHOD, so reading one off the fixture to assert on the
// spy is an unbound-method reference. The fixture is a bag of spies: let it be
// typed as one, and still be checked against the interface.
function runtime() {
  return {
    catalogue: vi.fn(async () => []),
    list: vi.fn(async () => []),
    request: vi.fn(async () => ({ status: 200, bytes: 0, truncated: false })),
    requirements: vi.fn(async () => ({})),
    start: vi.fn(async () => ({})),
    status: vi.fn(async () => ({})),
    disconnect: vi.fn(async () => ({})),
    prepareUse: vi.fn(async () => ({
      status: "ready" as const,
      connectionRef: {
        source: "connection" as const,
        provider: "player-one" as const,
        adapter: "google-workspace",
        id: "connection-1",
      },
      bindingId: "binding-1",
      consumer: "google-workspace",
      purpose: "test",
    })),
    cloudDriveReadiness: vi.fn(async () => ({ status: "missing_connection" as const })),
    cloudDriveAccessToken: vi.fn(async () => ({ accessToken: "access-token", expiresAt: Date.now() + 3_600_000 })), // secret-scan-ok: fixture
    mailboxAccessToken: vi.fn(async () => ({
      accessToken: "mailbox-token", // secret-scan-ok: fixture
      expiresAt: Date.now() + 60_000,
    })),
  } satisfies ConnectionRuntime;
}

function service(connectionRuntime: ConnectionRuntime): ConnectionService {
  return {
    runtime: connectionRuntime,
    hasAdapter: vi.fn(() => true),
    oauthCallback: vi.fn(async () => ({ statusCode: 200, html: "ok" })),
    brokeredCallback: vi.fn(async () => ({ location: "/oauth/brokered/result?status=connected" })),
    brokeredFinishInspect: vi.fn(async () => ({ kind: "not_found" as const })),
    brokeredFinishSubmit: vi.fn(async () => ({ kind: "not_found" as const })),
    sweepExpiredPendingBrokered: vi.fn(async () => 0),
  };
}

describe("gateway connection runtime", () => {
  afterEach(() => {
    clearGatewayConnectionRuntime();
  });

  it("binds the runtime owned by the successfully initialised gateway service", () => {
    const expected = runtime();
    const createService = vi.fn(() => service(expected));

    const created = initializeGatewayConnectionService({
      dependencies: { deliver: vi.fn() as never },
      createService,
    });

    expect(created?.runtime).toBe(expected);
    expect(getGatewayConnectionRuntime()).toBe(expected);
    expect(createService).toHaveBeenCalledTimes(1);
  });

  it("disables connections once without retrying or failing gateway boot", () => {
    const warn = vi.fn();
    const createService = vi.fn(() => {
      throw new Error("database unavailable");
    });

    const created = initializeGatewayConnectionService({
      dependencies: { deliver: vi.fn() as never },
      logger: { warn },
      createService,
    });

    expect(created).toBeNull();
    expect(getGatewayConnectionRuntime()).toBeUndefined();
    expect(createService).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("does not let a logger failure escape the fail-open boundary", () => {
    expect(() =>
      initializeGatewayConnectionService({
        dependencies: { deliver: vi.fn() as never },
        logger: {
          warn() {
            throw new Error("logger unavailable");
          },
        },
        createService() {
          throw new Error("database unavailable");
        },
      }),
    ).not.toThrow();
    expect(getGatewayConnectionRuntime()).toBeUndefined();
  });
});

/**
 * The Google Workspace Drive bridge learns its runtime AT BOOT, not on an
 * operator click.
 *
 * The boot-started workspace-sync daemon polls every minute
 * (`events/workspace-sync.ts`) and reaches `resolveConnectionRemoteFs` for
 * a memory-only rclone command; the first poll lands a minute after boot, long
 * before anyone opens the Workspaces page. While the Drive candidate store was
 * fed only by the Workspaces connect handler, every one of those
 * passes failed with "Google Workspace Drive runtime is unavailable" for the
 * whole life of the process -- about 1,400 log lines a day on mai from
 * 2026-08-30 19:58Z, with a healthy Drive connection sitting behind it.
 *
 * The plugin used to register `api.runtime.connections` from `register()`,
 * which is a late-binding proxy over the connections slot, so a boot-time
 * registration worked before the slot was filled. This is the runtime's
 * equivalent: the moment a gateway connection runtime exists, the bridge has
 * it.
 */
describe("the Google Workspace Drive bridge at boot", () => {
  const DRIVE_REMOTE = {
    id: "remote-1",
    remoteName: "gdrive-global-logical",
    provider: "gdrive" as const,
    connectionRefId: "vault-item-1",
    connectionProjectId: "project-a",
    createdAt: "2026-09-05T00:00:00.000Z",
  };

  afterEach(() => {
    clearGatewayConnectionRuntime();
    resetWorkspaceConnectionRuntimeForTests();
  });

  it("resolves a credential request made after boot with no connect RPC having run", async () => {
    const expected = runtime();

    initializeGatewayConnectionService({
      dependencies: { deliver: vi.fn() as never },
      createService: () => service(expected),
    });

    const resolved = await resolveConnectionRemoteFs(DRIVE_REMOTE, "Folder A");

    expect(expected.cloudDriveAccessToken).toHaveBeenCalledWith({
      provider: "gdrive",
      connectionId: "vault-item-1",
      caller: {
        sessionKey: buildCloudDriveSetupSessionKey("gdrive", "project-a"),
        agentId: "main",
        projectId: "project-a",
      },
    });
    expect(resolved.memoryOnlyConfig).toBe(true);
    expect(resolved.fs.startsWith(":drive,")).toBe(true);
    expect(resolved.fs.endsWith(":Folder A")).toBe(true);
  });

  it("is unavailable when no gateway connection service was initialised (the control)", async () => {
    await expect(resolveConnectionRemoteFs(DRIVE_REMOTE, "Folder A")).rejects.toThrow(
      "The connections runtime is unavailable",
    );
  });

  it("registers nothing when the connection service fails to start", async () => {
    initializeGatewayConnectionService({
      dependencies: { deliver: vi.fn() as never },
      logger: { warn: vi.fn() },
      createService() {
        throw new Error("database unavailable");
      },
    });

    await expect(resolveConnectionRemoteFs(DRIVE_REMOTE, "Folder A")).rejects.toThrow(
      "The connections runtime is unavailable",
    );
  });
});

describe("a connection started from the Connections page", () => {
  it("delivers nothing to a chat, since the page reads the outcome itself, and leaves chats' deliveries alone", async () => {
    const deliver = vi.fn(async () => ({ deliveryId: "d", status: "queued" as const }));
    let wrapped: ((params: any) => Promise<unknown>) | undefined;
    initializeGatewayConnectionService({
      dependencies: { deliver } as any,
      createService: ((dependencies: any) => {
        wrapped = dependencies.deliver;
        return { runtime: { catalogue: vi.fn(), list: vi.fn() } };
      }) as any,
    });
    await expect(wrapped?.({ sessionKey: CONNECTIONS_PAGE_SESSION })).resolves.toEqual(
      expect.objectContaining({ status: "dropped" }),
    );
    expect(deliver).not.toHaveBeenCalled();
    await wrapped?.({ sessionKey: "agent:main:chat-1" });
    expect(deliver).toHaveBeenCalledTimes(1);
  });
});
