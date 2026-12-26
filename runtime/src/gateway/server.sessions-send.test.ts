import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, type Mock, vi } from "vitest";
import { captureEnv } from "../test-utils/env.js";
import { agentCommand, getFreePort, installGatewayTestHooks, startGatewayServer, testState } from "./test-helpers.js";

const { createPlayerOneTools } = await import("../agents/player-one-tools.js");

// Full boot: sessions_send delivers through the gateway session-input
// service, which the minimal boot leaves null.
installGatewayTestHooks({ scope: "suite", minimalGateway: false });

let server: Awaited<ReturnType<typeof startGatewayServer>>;
let gatewayPort: number;
const gatewayToken = "test-token";
let envSnapshot: ReturnType<typeof captureEnv>;

type SessionSendTool = ReturnType<typeof createPlayerOneTools>[number];
const SESSION_SEND_E2E_TIMEOUT_MS = 10_000;
let cachedSessionsSendTool: SessionSendTool | null = null;

function getSessionsSendTool(): SessionSendTool {
  if (cachedSessionsSendTool) {
    return cachedSessionsSendTool;
  }
  const tool = createPlayerOneTools().find((candidate) => candidate.name === "oc_sessions_send");
  if (!tool) {
    throw new Error("missing sessions_send tool");
  }
  cachedSessionsSendTool = tool;
  return cachedSessionsSendTool;
}

beforeAll(async () => {
  envSnapshot = captureEnv(["PLAYER_ONE_GATEWAY_PORT", "PLAYER_ONE_GATEWAY_TOKEN", "PLAYER_ONE_GATEWAY_LISTEN_URL"]);
  delete process.env.PLAYER_ONE_GATEWAY_LISTEN_URL;
  gatewayPort = await getFreePort();
  testState.gatewayAuth = { mode: "token", token: gatewayToken };
  process.env.PLAYER_ONE_GATEWAY_PORT = String(gatewayPort);
  process.env.PLAYER_ONE_GATEWAY_TOKEN = gatewayToken;
  const { approveDevicePairing, requestDevicePairing } = await import("../infra/device-pairing.js");
  const { loadOrCreateDeviceIdentity, publicKeyRawBase64UrlFromPem } = await import("../infra/device-identity.js");
  const identity = loadOrCreateDeviceIdentity();
  const pending = await requestDevicePairing({
    deviceId: identity.deviceId,
    publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
    clientId: "player-one-cli",
    clientMode: "cli",
    role: "operator",
    scopes: ["operator.admin", "operator.read", "operator.write", "operator.approvals"],
    silent: false,
  });
  await approveDevicePairing(pending.request.requestId);
  server = await startGatewayServer(gatewayPort);
});

afterAll(async () => {
  await server.close();
  envSnapshot.restore();
});

describe("sessions_send gateway loopback", () => {
  it("returns after acceptance while the target turn is still running", async () => {
    const spy = agentCommand as unknown as Mock<(opts: unknown) => Promise<void>>;
    let releaseTarget: (() => void) | undefined;
    const targetTurn = new Promise<void>((resolve) => {
      releaseTarget = resolve;
    });
    spy.mockImplementation(async () => await targetTurn);

    // sessions_send now refuses an unknown target ("target chat does not exist"),
    // so the loopback session has to exist before the send.
    const { callGateway } = await import("./call.js");
    await callGateway({
      method: "sessions.patch",
      params: { key: "test-loopback", label: "test-loopback", failIfExists: true },
      timeoutMs: 5000,
    });

    const tool = getSessionsSendTool();

    const result = await tool.execute("call-loopback", {
      sessionKey: "agent:main:test-loopback",
      message: "ping",
      timeoutSeconds: 5,
    });
    const details = result.details as {
      status?: string;
      reply?: string;
      sessionKey?: string;
    };
    expect(details.status).toBe("accepted");
    expect(details.reply).toBeUndefined();
    expect(details.sessionKey).toBe("agent:main:test-loopback");

    // Acceptance returns before dispatch, so wait for the target turn to start.
    // Between the two the session-input queue stores the send, claims it and
    // hands it to the agent handler, which saves the session entry before it
    // dispatches: three SQLite writes. That takes about 90 ms on an idle
    // machine, and vi.waitFor's default of one second ran out on a loaded
    // battery runner (runtime-gateway-full-boot, v4.0.9), so the wait has the
    // ten seconds this file already gives a whole send.
    await vi.waitFor(() => expect(spy).toHaveBeenCalled(), { timeout: SESSION_SEND_E2E_TIMEOUT_MS });
    const firstCall = spy.mock.calls[0]?.[0] as
      | { lane?: string; inputProvenance?: { kind?: string; sourceTool?: string } }
      | undefined;
    // The tool no longer pins the dispatch to the nested lane; the runtime only
    // reroutes there while the resource governor is actively shedding
    // (server-methods/agent.ts). A plain send therefore runs on the default lane.
    expect(firstCall?.lane).toBeUndefined();
    // oc_sessions_send is deprecated in favour of teammate(action=start|send),
    // which is now the tool recorded as the provenance source.
    expect(firstCall?.inputProvenance).toMatchObject({
      kind: "inter_session",
      sourceTool: "teammate",
    });
    releaseTarget?.();
  });
});

describe("sessions_send label lookup", () => {
  it("finds a session by label and accepts the message", { timeout: SESSION_SEND_E2E_TIMEOUT_MS }, async () => {
    // This is an operator feature; enable broader session tool targeting for this test.
    const configPath = process.env.PLAYER_ONE_CONFIG_PATH;
    if (!configPath) {
      throw new Error("PLAYER_ONE_CONFIG_PATH missing in gateway test environment");
    }
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await fs.writeFile(
      configPath,
      JSON.stringify({ tools: { sessions: { visibility: "all" } } }, null, 2) + "\n",
      "utf-8",
    );

    const spy = agentCommand as unknown as Mock<(opts: unknown) => Promise<void>>;
    spy.mockResolvedValue(undefined);

    // First, create a session with a label via sessions.patch
    const { callGateway } = await import("./call.js");
    await callGateway({
      method: "sessions.patch",
      params: { key: "test-labeled-session", label: "my-test-worker", failIfExists: true },
      timeoutMs: 5000,
    });

    const tool = createPlayerOneTools({
      config: {
        tools: {
          sessions: {
            visibility: "all",
          },
        },
      },
    }).find((candidate) => candidate.name === "oc_sessions_send");
    if (!tool) {
      throw new Error("missing sessions_send tool");
    }

    // Send using label instead of sessionKey
    const result = await tool.execute("call-by-label", {
      label: "my-test-worker",
      message: "hello labeled session",
      timeoutSeconds: 5,
    });
    const details = result.details as {
      status?: string;
      reply?: string;
      sessionKey?: string;
    };
    expect(details.status).toBe("accepted");
    expect(details.reply).toBeUndefined();
    expect(details.sessionKey).toBe("agent:main:test-labeled-session");
  });
});
