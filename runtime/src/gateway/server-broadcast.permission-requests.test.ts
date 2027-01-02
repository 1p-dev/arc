import { afterEach, describe, expect, it, vi } from "vitest";
import { getAppCredentialStore } from "../apps/app-credential.js";
import type { AppProjectLookup } from "../apps/permissions/index.js";
import { PERMISSION_REQUEST_CHANGED_EVENT } from "../permission-requests/registry.js";
import { eventProjectScopeOf } from "./event-project-scope.js";
import { ADMIN_SCOPE } from "./method-scopes.js";
import { PLATFORM_CALLER_EVENT_POLICY } from "./platform-caller.js";
import { createGatewayBroadcaster, EVENT_SCOPE_GUARDS } from "./server-broadcast.js";
import { GATEWAY_EVENTS } from "./server-methods-list.js";
import type { GatewayWsClient } from "./server/ws-types.js";

const PROJECT_A = "aaaaaaaa-0000-4000-8000-00000000000a";
const PRETEND_PROJECT = "bbbbbbbb-0000-4000-8000-00000000000b";

const SAMPLE_PAYLOAD = {
  event: "requested",
  id: "req-1",
  request: {
    id: "req-1",
    status: "pending",
    requesterId: "main",
    requesterName: "Mai",
    targetId: "scout",
    targetName: "Scout",
    question: "Mai asks to let Scout use Everything",
    asked: "let Scout use Everything",
    change: { kind: "mode", mode: "everything" },
    sessionKey: "agent:main:main",
    createdAtMs: 1_000,
    expiresAtMs: 1_801_000,
  },
};

function makeClient(opts: { connId: string; role?: string; scopes?: string[]; internal?: Record<string, unknown> }) {
  const socket = { bufferedAmount: 0, send: vi.fn(), close: vi.fn() };
  const client: GatewayWsClient = {
    socket: socket as unknown as GatewayWsClient["socket"],
    connect: {
      role: opts.role ?? "operator",
      scopes: opts.scopes ?? [],
    } as unknown as GatewayWsClient["connect"],
    connId: opts.connId,
    ...(opts.internal ? { internal: opts.internal as unknown as GatewayWsClient["internal"] } : {}),
  } as GatewayWsClient;
  return { client, socket };
}

describe("permission.request.changed broadcast fence", () => {
  const mintedCredentials: string[] = [];

  afterEach(() => {
    const store = getAppCredentialStore();
    for (const cred of mintedCredentials.splice(0)) {
      store.revoke(cred);
    }
  });

  function mintAppCred(opts: {
    source: "arc" | "project";
    name: string;
    scopeProjectId: string;
    mintedByOwner: boolean;
    scopes: string[];
  }) {
    const record = getAppCredentialStore().mint({
      ref:
        opts.source === "project"
          ? { source: "project", name: opts.name, projectId: opts.scopeProjectId }
          : { source: "arc", name: opts.name },
      title: opts.name,
      scopeProjectId: opts.scopeProjectId,
      scopes: opts.scopes,
      mintedByOwner: opts.mintedByOwner,
    });
    mintedCredentials.push(record.credential);
    return {
      source: opts.source,
      name: opts.name,
      scopeProjectId: opts.scopeProjectId,
      credential: record.credential,
      mintedByOwner: opts.mintedByOwner,
    };
  }

  it("declares the event in all gateway registries and fences", () => {
    expect(GATEWAY_EVENTS).toContain(PERMISSION_REQUEST_CHANGED_EVENT);
    expect(EVENT_SCOPE_GUARDS[PERMISSION_REQUEST_CHANGED_EVENT]).toEqual([ADMIN_SCOPE]);
    expect(eventProjectScopeOf(PERMISSION_REQUEST_CHANGED_EVENT)).toBe("instance");
    expect(PLATFORM_CALLER_EVENT_POLICY[PERMISSION_REQUEST_CHANGED_EVENT]).toBe("fence");
  });

  it("delivers only to owner-authorized admin viewers and blocks every other viewer kind", () => {
    const ownerOperator = makeClient({ connId: "owner-admin", role: "operator", scopes: [ADMIN_SCOPE] });
    const ownerApp = makeClient({
      connId: "owner-app",
      role: "operator",
      scopes: [ADMIN_SCOPE],
      internal: {
        app: mintAppCred({
          source: "arc",
          name: "arc-live",
          scopeProjectId: PROJECT_A,
          mintedByOwner: true,
          scopes: [ADMIN_SCOPE],
        }),
      },
    });
    const nonOwnerApp = makeClient({
      connId: "non-owner-app",
      role: "operator",
      scopes: [ADMIN_SCOPE],
      internal: {
        app: mintAppCred({
          source: "arc",
          name: "arc-live",
          scopeProjectId: PROJECT_A,
          mintedByOwner: false,
          scopes: [ADMIN_SCOPE],
        }),
      },
    });
    const pretendApp = makeClient({
      connId: "pretend-app",
      role: "operator",
      scopes: [ADMIN_SCOPE],
      internal: {
        app: mintAppCred({
          source: "project",
          name: "test-app",
          scopeProjectId: PRETEND_PROJECT,
          mintedByOwner: true,
          scopes: [ADMIN_SCOPE],
        }),
      },
    });
    const readOnlyViewer = makeClient({ connId: "read-only", role: "operator", scopes: ["operator.read"] });
    const writeOnlyViewer = makeClient({ connId: "write-only", role: "operator", scopes: ["operator.write"] });
    const approvalsOnly = makeClient({ connId: "approvals-only", role: "operator", scopes: ["operator.approvals"] });
    const pairingOnly = makeClient({ connId: "pairing-only", role: "operator", scopes: ["operator.pairing"] });
    const remoteNode = makeClient({ connId: "remote-node", role: "node", scopes: [ADMIN_SCOPE] });
    const sandboxedRuntime = makeClient({
      connId: "sandboxed-local-runtime",
      role: "operator",
      scopes: [ADMIN_SCOPE],
      internal: { localRuntimeCapability: { token: "local" } },
    });
    const softwareCaller = makeClient({
      connId: "software-platform-caller",
      role: "operator",
      scopes: [ADMIN_SCOPE],
      internal: { platformCaller: { actor: "caller-1", scopes: ["read"] } },
    });
    const nonOwnerApiKey = makeClient({
      connId: "non-owner-api-key",
      role: "operator",
      scopes: [ADMIN_SCOPE],
      internal: { apiKeyCaller: { keyId: "k1", scopes: ["mcp.read"] } },
    });

    const all = [
      ownerOperator,
      ownerApp,
      nonOwnerApp,
      pretendApp,
      readOnlyViewer,
      writeOnlyViewer,
      approvalsOnly,
      pairingOnly,
      remoteNode,
      sandboxedRuntime,
      softwareCaller,
      nonOwnerApiKey,
    ];
    const appProjects: AppProjectLookup = {
      projectOfSession: () => PROJECT_A,
      canonicalSessionKey: (key) => key.trim().toLowerCase(),
      jobInProject: () => false,
      isPretendProject: (projectId) => projectId === PRETEND_PROJECT,
    };

    const { broadcast, broadcastToConnIds } = createGatewayBroadcaster({
      clients: new Set(all.map((entry) => entry.client)),
      appProjects,
    });

    broadcast(PERMISSION_REQUEST_CHANGED_EVENT, SAMPLE_PAYLOAD);

    expect(ownerOperator.socket.send).toHaveBeenCalledTimes(1);
    expect(ownerApp.socket.send).toHaveBeenCalledTimes(1);
    for (const blocked of [
      nonOwnerApp,
      pretendApp,
      readOnlyViewer,
      writeOnlyViewer,
      approvalsOnly,
      pairingOnly,
      remoteNode,
      sandboxedRuntime,
      softwareCaller,
      nonOwnerApiKey,
    ]) {
      expect(blocked.socket.send, blocked.client.connId).not.toHaveBeenCalled();
    }

    // Targeted broadcastToConnIds must still enforce the same fence.
    broadcastToConnIds(
      PERMISSION_REQUEST_CHANGED_EVENT,
      SAMPLE_PAYLOAD,
      new Set(all.map((entry) => entry.client.connId)),
    );
    expect(ownerOperator.socket.send).toHaveBeenCalledTimes(2);
    expect(ownerApp.socket.send).toHaveBeenCalledTimes(2);
    for (const blocked of [
      nonOwnerApp,
      pretendApp,
      readOnlyViewer,
      writeOnlyViewer,
      approvalsOnly,
      pairingOnly,
      remoteNode,
      sandboxedRuntime,
      softwareCaller,
      nonOwnerApiKey,
    ]) {
      expect(blocked.socket.send, `${blocked.client.connId} targeted`).not.toHaveBeenCalled();
    }
  });
});
