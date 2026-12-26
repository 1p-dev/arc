import { afterEach, describe, expect, test, vi } from "vitest";
import { getAppCredentialStore } from "../apps/app-credential.js";
import { APP_CREDENTIAL_SCOPES, type AppProjectLookup } from "../apps/permissions/index.js";
import type { PlayerOneConfig } from "../config/config.js";
import {
  ADMIN_SCOPE,
  APPROVALS_SCOPE,
  PAIRING_SCOPE,
  READ_SCOPE,
  resolveRequiredOperatorScopeForMethod,
  WRITE_SCOPE,
} from "./method-scopes.js";
import { NodeRegistry } from "./node-registry.js";
import type { PlatformCallerSessionLookup } from "./platform-caller-session.js";
import { openPlatformCallerConnection, type PlatformCallerConnection } from "./platform-caller.js";
import { createGatewayBroadcaster, EVENT_SCOPE_GUARDS } from "./server-broadcast.js";
import { createNodeSubscriptionManager } from "./server-node-subscriptions.js";
import { appConnectionMark } from "./server/ws-connection/app-credential-connect.js";
import type { GatewayWsClient } from "./server/ws-types.js";

/**
 * `chat` and `agent` broadcast events require `operator.read`, matching `chat.history` and
 * `sessions.list`. The web app and read-bearing operator sockets receive them over broadcast,
 * subscribed nodes receive them through `nodeSendToSession`, and software platform callers and
 * Arc apps keep their own-session and project-scoped delivery.
 */

const PROJECT_A = "aaaaaaaa-0000-4000-8000-00000000000a";
const PROJECT_B = "bbbbbbbb-0000-4000-8000-00000000000b";
const SESSION_A = "agent:main:dashboard:aaaa";
const SESSION_B = "agent:main:dashboard:bbbb";
const SOFTWARE_ACTOR = "product:fold";
const SOFTWARE_OWN_SESSION = "agent:main:software:own-session-1";
const OPERATOR_MAIN_SESSION = "agent:main:main";

const EVENTS = [
  [
    "chat",
    (sessionKey: string) => ({
      runId: "run-1",
      sessionKey,
      seq: 1,
      state: "delta",
      message: { role: "assistant", content: [{ type: "text", text: "hello" }], timestamp: 1 },
    }),
  ],
  [
    "agent",
    (sessionKey: string) => ({
      runId: "run-1",
      sessionKey,
      seq: 1,
      stream: "assistant",
      ts: 1,
      data: { text: "hello", delta: "hello" },
    }),
  ],
] as const;

const mintedCredentials: string[] = [];
const openedSoftwareConnections: PlatformCallerConnection[] = [];

afterEach(() => {
  const store = getAppCredentialStore();
  while (mintedCredentials.length > 0) {
    const credential = mintedCredentials.pop();
    if (credential) {
      store.revoke(credential);
    }
  }
  while (openedSoftwareConnections.length > 0) {
    openedSoftwareConnections.pop()?.end();
  }
});

function connection(
  role: string | undefined,
  scopes: string[],
  opts?: { connId?: string; deviceId?: string; internal?: GatewayWsClient["internal"] },
) {
  const socket = { bufferedAmount: 0, send: vi.fn(), close: vi.fn() };
  const connId =
    opts?.connId ?? `conn-${role ?? "default"}-${scopes.join("+") || "none"}${opts?.internal ? "-internal" : ""}`;
  const client = {
    socket: socket as unknown as GatewayWsClient["socket"],
    connect: {
      role,
      scopes,
      client: {
        id: opts?.deviceId ?? connId,
        mode: role === "node" ? "node" : "webchat",
        version: "1",
        platform: "web",
      },
      ...(opts?.deviceId ? { device: { id: opts.deviceId } } : {}),
    } as unknown as GatewayWsClient["connect"],
    connId,
    ...(opts?.internal ? { internal: opts.internal } : {}),
  } as GatewayWsClient;
  return { client, socket };
}

function webAppConnection() {
  return connection("operator", [ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE, APPROVALS_SCOPE, PAIRING_SCOPE], {
    connId: "conn-web-app",
  });
}

function appConnection(kind: "installation" | "project") {
  const record =
    kind === "installation"
      ? getAppCredentialStore().mint({
          ref: { source: "arc", name: "arc-live" },
          title: "Arc live",
          mintedByOwner: true,
          scopeProjectId: PROJECT_A,
        })
      : getAppCredentialStore().mint({
          ref: { source: "project", projectId: PROJECT_A, name: "project-app" },
          title: "Project app",
          scopeProjectId: PROJECT_A,
        });
  mintedCredentials.push(record.credential);
  return connection("operator", [...APP_CREDENTIAL_SCOPES], {
    connId: `conn-app-${kind}`,
    internal: { app: appConnectionMark(record) },
  });
}

function softwareCallerConnection(actor = SOFTWARE_ACTOR) {
  const conn = openPlatformCallerConnection({
    actor,
    expiresAtMs: Date.now() + 300_000,
    token: "test-platform-caller-token", // secret-scan-ok: inert test fixture
    checker: {
      check: async () => ({
        outcome: "allow",
        actor,
        expiresAtMs: Date.now() + 300_000,
      }),
    },
    onExpired: vi.fn(),
  });
  openedSoftwareConnections.push(conn);
  return connection("operator", [READ_SCOPE, WRITE_SCOPE], {
    connId: `conn-software-${actor}`,
    internal: { platformCaller: conn },
  });
}

const fakeAppProjects: AppProjectLookup = {
  projectOfSession: (key) =>
    key === SESSION_A ? PROJECT_A : key === SESSION_B ? PROJECT_B : "00000000-0000-0000-0000-000000000000",
  canonicalSessionKey: (key) => key.trim().toLowerCase(),
  jobInProject: () => false,
};

const fakePlatformSessions: PlatformCallerSessionLookup = (sessionKey) => {
  const canonicalKey = sessionKey.trim().toLowerCase();
  if (canonicalKey === SOFTWARE_OWN_SESSION) {
    return {
      cfg: {} as PlayerOneConfig,
      canonicalKey,
      entry: {
        sessionId: "session-software-own",
        updatedAt: 1,
        messageOrigin: "api",
        startedBy: `software:${SOFTWARE_ACTOR}`,
      },
    };
  }
  return {
    cfg: {} as PlayerOneConfig,
    canonicalKey,
    entry: {
      sessionId: "session-operator-main",
      updatedAt: 1,
    },
  };
};

describe("chat and agent broadcast scopes", () => {
  test("declare READ_SCOPE matching session read methods", () => {
    expect(resolveRequiredOperatorScopeForMethod("chat.history")).toBe(READ_SCOPE);
    expect(resolveRequiredOperatorScopeForMethod("sessions.list")).toBe(READ_SCOPE);
    expect(EVENT_SCOPE_GUARDS.chat).toEqual([READ_SCOPE]);
    expect(EVENT_SCOPE_GUARDS.agent).toEqual([READ_SCOPE]);
  });

  test.each(EVENTS)("reaches the web app and read-bearing operator connections for %s", (event, makePayload) => {
    const targets = [
      webAppConnection(),
      connection("operator", [ADMIN_SCOPE]),
      connection("operator", [WRITE_SCOPE]),
      connection("operator", [READ_SCOPE]),
      connection(undefined, [READ_SCOPE]),
    ];
    const payload = makePayload(SESSION_A);
    const { broadcast } = createGatewayBroadcaster({
      clients: new Set(targets.map(({ client }) => client)),
      appProjects: fakeAppProjects,
      platformSessionLookup: fakePlatformSessions,
    });

    broadcast(event, payload, { dropIfSlow: true });

    for (const { client, socket } of targets) {
      expect(socket.send, client.connId).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(socket.send.mock.calls[0]?.[0]))).toMatchObject({
        type: "event",
        event,
        payload,
      });
    }
  });

  test.each(EVENTS)(
    "withholds %s from narrower operator and node connections on broadcast and targeted send",
    (event, makePayload) => {
      const webApp = webAppConnection();
      const narrower = [
        connection("operator", []),
        connection("operator", [APPROVALS_SCOPE]),
        connection("operator", [PAIRING_SCOPE]),
        connection("operator", [APPROVALS_SCOPE, PAIRING_SCOPE]),
        connection("node", []),
        connection("node", [READ_SCOPE, ADMIN_SCOPE]),
      ];
      const all = [webApp, ...narrower];
      const payload = makePayload(SESSION_A);
      const { broadcast, broadcastToConnIds } = createGatewayBroadcaster({
        clients: new Set(all.map(({ client }) => client)),
        appProjects: fakeAppProjects,
        platformSessionLookup: fakePlatformSessions,
      });

      broadcast(event, payload);
      expect(webApp.socket.send).toHaveBeenCalledTimes(1);
      for (const { client, socket } of narrower) {
        expect(socket.send, client.connId).not.toHaveBeenCalled();
      }

      webApp.socket.send.mockClear();
      broadcastToConnIds(event, payload, new Set(all.map(({ client }) => client.connId)));
      expect(webApp.socket.send).toHaveBeenCalledTimes(1);
      for (const { client, socket } of narrower) {
        expect(socket.send, client.connId).not.toHaveBeenCalled();
      }
    },
  );

  test.each(EVENTS)(
    "delivers %s to subscribed nodes via nodeSendToSession while keeping broadcast off node sockets",
    (event, makePayload) => {
      const webApp = webAppConnection();
      const subscribedNode = connection("node", [], { connId: "conn-node-sub", deviceId: "node-sub" });
      const unsubscribedNode = connection("node", [], { connId: "conn-node-other", deviceId: "node-other" });
      const nodeRegistry = new NodeRegistry();
      nodeRegistry.register(subscribedNode.client, { remoteIp: "127.0.0.1", label: "Subscribed" });
      nodeRegistry.register(unsubscribedNode.client, { remoteIp: "127.0.0.1", label: "Other" });

      const nodeSubscriptions = createNodeSubscriptionManager();
      nodeSubscriptions.subscribe("node-sub", SESSION_A);
      const nodeSendToSession = (sessionKey: string, evt: string, payload: unknown) =>
        nodeSubscriptions.sendToSession(sessionKey, evt, payload, ({ nodeId, event: nodeEvent, payloadJSON }) => {
          nodeRegistry.sendEvent(nodeId, nodeEvent, payloadJSON ? JSON.parse(payloadJSON) : undefined);
        });

      const { broadcast } = createGatewayBroadcaster({
        clients: new Set([webApp.client, subscribedNode.client, unsubscribedNode.client]),
        appProjects: fakeAppProjects,
        platformSessionLookup: fakePlatformSessions,
      });

      const payload = makePayload(SESSION_A);
      broadcast(event, payload);
      nodeSendToSession(SESSION_A, event, payload);

      expect(webApp.socket.send).toHaveBeenCalledTimes(1);
      expect(subscribedNode.socket.send).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(subscribedNode.socket.send.mock.calls[0]?.[0]))).toMatchObject({
        type: "event",
        event,
        payload,
      });
      expect(unsubscribedNode.socket.send).not.toHaveBeenCalled();
    },
  );

  test.each(EVENTS)("preserves own-session delivery of %s to software platform callers", (event, makePayload) => {
    const software = softwareCallerConnection();
    const { broadcast } = createGatewayBroadcaster({
      clients: new Set([software.client]),
      appProjects: fakeAppProjects,
      platformSessionLookup: fakePlatformSessions,
    });

    const ownPayload = makePayload(SOFTWARE_OWN_SESSION);
    broadcast(event, ownPayload);
    expect(software.socket.send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(software.socket.send.mock.calls[0]?.[0]))).toMatchObject({
      type: "event",
      event,
      payload: ownPayload,
    });

    software.socket.send.mockClear();
    broadcast(event, makePayload(OPERATOR_MAIN_SESSION));
    expect(software.socket.send).not.toHaveBeenCalled();
  });

  test.each(EVENTS)("preserves project-scoped delivery of %s to Arc apps", (event, makePayload) => {
    const installApp = appConnection("installation");
    const projectApp = appConnection("project");
    const { broadcast } = createGatewayBroadcaster({
      clients: new Set([installApp.client, projectApp.client]),
      appProjects: fakeAppProjects,
      platformSessionLookup: fakePlatformSessions,
    });

    const ownProjectPayload = makePayload(SESSION_A);
    broadcast(event, ownProjectPayload);
    for (const { client, socket } of [installApp, projectApp]) {
      expect(socket.send, client.connId).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(socket.send.mock.calls[0]?.[0]))).toMatchObject({
        type: "event",
        event,
        payload: ownProjectPayload,
      });
    }

    installApp.socket.send.mockClear();
    projectApp.socket.send.mockClear();
    broadcast(event, makePayload(SESSION_B));
    expect(installApp.socket.send).not.toHaveBeenCalled();
    expect(projectApp.socket.send).not.toHaveBeenCalled();
  });
});
