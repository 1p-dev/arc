import os from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { WebSocket } from "ws";
import { rawDataToString } from "../infra/ws.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../utils/message-channel.js";
import { NodeRegistry } from "./node-registry.js";
import { getProcessPlayerOneAuthService } from "./player-one-auth-process.js";
import {
  connectReq,
  installGatewayTestHooks,
  onceMessage,
  startServerWithClient,
  trackConnectChallengeNonce,
} from "./test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

afterEach(() => {
  vi.restoreAllMocks();
});

type Frame = { type?: string; event?: string; payload?: { type?: string } | null };

test("a computer hears hello-ok before a call made the moment it is registered", async () => {
  // What the quota read does on connect: it calls the computer in the same tick as its registration.
  // The original is read from its descriptor: looked up inside the spy, it would be the spy itself.
  const register = Object.getOwnPropertyDescriptor(NodeRegistry.prototype, "register")!
    .value as NodeRegistry["register"];
  vi.spyOn(NodeRegistry.prototype, "register").mockImplementation(function (this: NodeRegistry, client, opts) {
    const session = register.call(this, client, opts);
    void this.invoke({ nodeId: session.nodeId, command: "process.stream.open", timeoutMs: 1_000 }).catch(() => {});
    return session;
  });

  const started = await startServerWithClient("secret");
  let ws: WebSocket | undefined;
  try {
    const service = await getProcessPlayerOneAuthService();
    const bootstrapToken = await service.issueBootstrapToken("node");
    ws = new WebSocket(`ws://127.0.0.1:${started.port}`);
    trackConnectChallengeNonce(ws);
    const heard: string[] = [];
    ws.on("message", (data) => {
      const frame = JSON.parse(rawDataToString(data)) as Frame;
      if (frame.type === "res" && frame.payload?.type === "hello-ok") {
        heard.push("hello-ok");
      } else if (frame.type === "event" && frame.event === "node.invoke.request") {
        heard.push("node.invoke.request");
      }
    });
    const called = onceMessage(ws, (frame) => frame.type === "event" && frame.event === "node.invoke.request");
    await new Promise<void>((resolve, reject) => {
      ws!.once("open", () => resolve());
      ws!.once("error", reject);
    });

    const connected = await connectReq(ws, {
      skipDefaultAuth: true,
      bootstrapToken: bootstrapToken!, // secret-scan-ok: minted at runtime
      role: "node",
      scopes: [],
      commands: ["process.stream.open"],
      client: {
        id: GATEWAY_CLIENT_NAMES.NODE_HOST,
        displayName: "Ann's PC",
        version: "1.0.0",
        platform: "linux",
        mode: GATEWAY_CLIENT_MODES.NODE,
      },
      deviceIdentityPath: path.join(
        process.env.PLAYER_ONE_STATE_DIR ?? os.tmpdir(),
        "test-device-identities",
        "hello-order.json",
      ),
    });
    expect(connected.ok, connected.error?.message).toBe(true);
    await called;

    expect(heard).toEqual(["hello-ok", "node.invoke.request"]);
  } finally {
    ws?.close();
    started.ws.close();
    await started.server.close();
    started.envSnapshot.restore();
  }
});
