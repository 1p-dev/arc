import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { WebSocket } from "ws";
import {
  clearLocalRuntimeGatewayCapabilitiesForTest,
  getLocalRuntimeGatewayCapabilityMetadata,
  issueLocalRuntimeGatewayCapability,
  revokeLocalRuntimeGatewayCapability,
} from "./local-runtime-capability.js";
import {
  connectOk,
  connectReq,
  installGatewayTestHooks,
  rpcReq,
  startServerWithClient,
  trackConnectChallengeNonce,
} from "./test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

async function openTrackedWebSocket(port: number): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  trackConnectChallengeNonce(ws);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout waiting for websocket")), 5_000);
    ws.once("open", () => {
      clearTimeout(timer);
      resolve();
    });
    ws.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
  return ws;
}

describe("gateway local runtime capability authentication", () => {
  beforeEach(() => clearLocalRuntimeGatewayCapabilitiesForTest());
  afterEach(() => clearLocalRuntimeGatewayCapabilitiesForTest());

  test("authenticates a loopback child and enforces its exact method grant", async () => {
    const started = await startServerWithClient("shared-operator-token");
    let capabilityWs: WebSocket | undefined;
    try {
      const issued = issueLocalRuntimeGatewayCapability({
        agentId: "agent-1",
        projectId: "project-1",
        sessionKey: "agent:agent-1:session-1",
        allowedMethods: ["health"],
        runtimeIdentity: "player-one-agent-22001",
        runtimeUid: 22_001,
      });
      capabilityWs = await openTrackedWebSocket(started.port);

      const connected = await connectReq(capabilityWs, {
        skipDefaultAuth: true,
        token: issued.token,
        device: null,
        role: "node",
        scopes: ["operator.admin"],
      });
      expect(connected.ok).toBe(true);
      expect(connected.payload?.type).toBe("hello-ok");
      expect(connected.payload?.features).toEqual({ methods: ["health"], events: [], capabilities: [] });
      expect(connected.payload?.snapshot).toMatchObject({ presence: [], health: {} });
      expect(connected.payload?.snapshot as { configPath?: unknown; sessionDefaults?: unknown }).not.toHaveProperty(
        "configPath",
      );
      expect(connected.payload?.snapshot as { configPath?: unknown; sessionDefaults?: unknown }).not.toHaveProperty(
        "sessionDefaults",
      );
      expect(JSON.stringify(connected)).not.toContain(issued.token);

      const allowed = await rpcReq(capabilityWs, "health");
      expect(allowed.ok).toBe(true);

      const denied = await rpcReq(capabilityWs, "config.get");
      expect(denied.ok).toBe(false);
      expect(denied.error?.message).toBe("method not permitted by local runtime capability");
      expect(JSON.stringify(denied)).not.toContain(issued.token);

      expect(getLocalRuntimeGatewayCapabilityMetadata(issued.capability.capabilityId)).toMatchObject({
        agentId: "agent-1",
        projectId: "project-1",
        sessionKey: "agent:agent-1:session-1",
        runtimeIdentity: "player-one-agent-22001",
        runtimeUid: 22_001,
        lastUsedAtMs: expect.any(Number),
      });

      expect(revokeLocalRuntimeGatewayCapability(issued.capability.capabilityId)).toBe(true);
      const revoked = await rpcReq(capabilityWs, "health");
      expect(revoked.ok).toBe(false);
      expect(revoked.error?.message).toBe("method not permitted by local runtime capability");

      await connectOk(started.ws, { device: null });
      const sharedAuthStillWorks = await rpcReq(started.ws, "health");
      expect(sharedAuthStillWorks.ok).toBe(true);
    } finally {
      capabilityWs?.close();
      started.ws.close();
      await started.server.close();
      started.envSnapshot.restore();
    }
  });
});
