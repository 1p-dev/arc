import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { getActivePluginRegistry } from "../plugins/runtime.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../utils/message-channel.js";
import {
  clearLocalRuntimeGatewayCapabilitiesForTest,
  issueLocalRuntimeGatewayCapability,
} from "./local-runtime-capability.js";
import {
  connectReq,
  installGatewayTestHooks,
  resetTestPluginRegistry,
  rpcReq,
  setTestPluginRegistry,
  startServerWithClient,
  trackConnectChallengeNonce,
} from "./test-helpers.js";

installGatewayTestHooks({ minimalGateway: false });

// Fake values: no real credential appears in this file.
const GATEWAY_TOKEN = "runtime-self-fixture"; // secret-scan-ok: test fixture
const PROBE_METHOD = "test.runtimeSelfFlags";

// The headers a reverse proxy adds when it relays a request.
const PROXIED: Array<Record<string, string>> = [
  { "x-forwarded-for": "127.0.0.1" },
  { "x-forwarded-for": "203.0.113.10" },
  { "x-real-ip": "127.0.0.1" },
  { forwarded: "for=127.0.0.1" },
  { "x-forwarded-proto": "https" },
  { via: "1.1 proxy" },
];

type Started = Awaited<ReturnType<typeof startServerWithClient>>;

async function openTrackedWebSocket(params: { port: number; headers?: Record<string, string> }): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${params.port}`, params.headers ? { headers: params.headers } : undefined);
  trackConnectChallengeNonce(ws);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  return ws;
}

async function startBehindLoopbackProxy(wsHeaders?: Record<string, string>): Promise<Started> {
  // A reverse proxy on loopback is trusted, as on a live install behind one.
  const { writeConfigFile } = await import("../config/config.js");
  await writeConfigFile({ gateway: { trustedProxies: ["127.0.0.1", "::1"] } });
  return await startServerWithClient(GATEWAY_TOKEN, wsHeaders ? { wsHeaders } : undefined);
}

/**
 * The host CLI's device is paired already on a live install. Pair it here the
 * way a first local run does (before the proxy is trusted), then trust the
 * loopback proxy and open the socket under test.
 */
async function startPairedHostCliBehindLoopbackProxy(wsHeaders?: Record<string, string>) {
  const { writeConfigFile } = await import("../config/config.js");
  await writeConfigFile({ gateway: {} });
  const started = await startServerWithClient(GATEWAY_TOKEN);
  const paired = await connectAsHostCli(started.ws);
  expect(paired.ok, JSON.stringify(paired.error)).toBe(true);
  started.ws.close();
  await writeConfigFile({ gateway: { trustedProxies: ["127.0.0.1", "::1"] } });
  const ws = await openTrackedWebSocket({ port: started.port, headers: wsHeaders });
  return { ...started, ws };
}

async function stop(started: Started) {
  started.ws.close();
  await started.server.close();
  started.envSnapshot.restore();
}

function connectAsHostCli(ws: WebSocket) {
  return connectReq(ws, {
    token: GATEWAY_TOKEN,
    client: {
      id: GATEWAY_CLIENT_NAMES.CLI,
      version: "1.0.0",
      platform: "linux",
      mode: GATEWAY_CLIENT_MODES.CLI,
    },
    scopes: ["operator.admin"],
  });
}

beforeEach(() => {
  clearLocalRuntimeGatewayCapabilitiesForTest();
  const base = getActivePluginRegistry();
  if (!base) {
    throw new Error("no active plugin registry");
  }
  // Reports what the gateway decided about the calling connection.
  setTestPluginRegistry({
    ...base,
    gatewayHandlers: {
      ...base.gatewayHandlers,
      [PROBE_METHOD]: ({ respond, client }) => {
        respond(true, {
          localHostOperator:
            (client?.internal as { localHostOperator?: boolean } | undefined)?.localHostOperator === true,
        });
      },
    },
  });
});

afterEach(() => {
  clearLocalRuntimeGatewayCapabilitiesForTest();
  resetTestPluginRegistry();
});

describe("runtime-self checks with a loopback reverse proxy in trustedProxies", () => {
  it("lets a local runtime process connect with its capability over a direct loopback socket", async () => {
    const started = await startBehindLoopbackProxy();
    try {
      const issued = issueLocalRuntimeGatewayCapability({
        agentId: "agent-1",
        projectId: "project-1",
        sessionKey: "agent:agent-1:session-1",
        allowedMethods: ["health"],
        runtimeIdentity: "player-one-agent-22001",
        runtimeUid: 22_001,
      });
      const connected = await connectReq(started.ws, {
        skipDefaultAuth: true,
        token: issued.token,
        device: null,
        role: "node",
        scopes: ["operator.admin"],
      });
      expect(connected.ok).toBe(true);
      expect(connected.payload?.features).toEqual({ methods: ["health"], events: [], capabilities: [] });
      expect(JSON.stringify(connected)).not.toContain(issued.token);
    } finally {
      await stop(started);
    }
  });

  it("refuses the same capability on a socket that carries any forwarding header", async () => {
    for (const headers of PROXIED) {
      const started = await startBehindLoopbackProxy(headers);
      try {
        const issued = issueLocalRuntimeGatewayCapability({
          agentId: "agent-1",
          projectId: "project-1",
          sessionKey: "agent:agent-1:session-1",
          allowedMethods: ["health"],
          runtimeIdentity: "player-one-agent-22001",
          runtimeUid: 22_001,
        });
        const connected = await connectReq(started.ws, {
          skipDefaultAuth: true,
          token: issued.token,
          device: null,
          role: "node",
          scopes: ["operator.admin"],
        });
        expect(connected.ok, JSON.stringify(Object.keys(headers))).toBe(false);
        expect(JSON.stringify(connected)).not.toContain(issued.token);
      } finally {
        await stop(started);
      }
    }
  });

  it("marks the host CLI on a direct loopback socket as the local host operator", async () => {
    const started = await startPairedHostCliBehindLoopbackProxy();
    try {
      const connected = await connectAsHostCli(started.ws);
      expect(connected.ok, JSON.stringify(connected.error)).toBe(true);
      const flags = await rpcReq<{ localHostOperator?: boolean }>(started.ws, PROBE_METHOD);
      expect(flags.ok, JSON.stringify(flags.error)).toBe(true);
      expect(flags.payload?.localHostOperator).toBe(true);
    } finally {
      await stop(started);
    }
  });

  it("never marks a proxied connection as the local host operator", async () => {
    for (const headers of PROXIED) {
      const started = await startPairedHostCliBehindLoopbackProxy(headers);
      try {
        const connected = await connectAsHostCli(started.ws);
        expect(connected.ok, JSON.stringify(Object.keys(headers))).toBe(true);
        const flags = await rpcReq<{ localHostOperator?: boolean }>(started.ws, PROBE_METHOD);
        expect(flags.ok, JSON.stringify(flags.error)).toBe(true);
        expect(flags.payload?.localHostOperator, JSON.stringify(Object.keys(headers))).toBe(false);
      } finally {
        await stop(started);
      }
    }
  });

  it("still needs the capability: a wrong one on a direct loopback socket is refused", async () => {
    const started = await startBehindLoopbackProxy();
    try {
      const issued = issueLocalRuntimeGatewayCapability({
        agentId: "agent-1",
        projectId: "project-1",
        sessionKey: "agent:agent-1:session-1",
        allowedMethods: ["health"],
        runtimeIdentity: "player-one-agent-22001",
        runtimeUid: 22_001,
      });
      // Same shape as a real capability, never issued.
      const unissued = `${issued.token.slice(0, -6)}${issued.token.endsWith("aaaaaa") ? "bbbbbb" : "aaaaaa"}`;
      const connected = await connectReq(started.ws, {
        skipDefaultAuth: true,
        token: unissued,
        device: null,
        role: "node",
        scopes: ["operator.admin"],
      });
      expect(connected.ok).toBe(false);
      expect(JSON.stringify(connected)).not.toContain(issued.token);
    } finally {
      await stop(started);
    }
  });

  it("still needs the CLI credential: a CLI with no token and no device is refused", async () => {
    const started = await startBehindLoopbackProxy();
    try {
      const connected = await connectReq(started.ws, {
        skipDefaultAuth: true,
        device: null,
        client: {
          id: GATEWAY_CLIENT_NAMES.CLI,
          version: "1.0.0",
          platform: "linux",
          mode: GATEWAY_CLIENT_MODES.CLI,
        },
        scopes: ["operator.admin"],
      });
      expect(connected.ok).toBe(false);
    } finally {
      await stop(started);
    }
  });

  it("still needs the CLI credential: a wrong token is refused at connect", async () => {
    const started = await startBehindLoopbackProxy();
    try {
      const connected = await connectReq(started.ws, {
        skipDefaultAuth: true,
        token: "wrong-fixture", // secret-scan-ok: test fixture
        client: {
          id: GATEWAY_CLIENT_NAMES.CLI,
          version: "1.0.0",
          platform: "linux",
          mode: GATEWAY_CLIENT_MODES.CLI,
        },
        scopes: ["operator.admin"],
      });
      expect(connected.ok).toBe(false);
    } finally {
      await stop(started);
    }
  });
});
