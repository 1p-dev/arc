import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlatformCallerCheckInput } from "../plugins/host-apps-bridge.js";
import type { ResolvedGatewayAuth } from "./auth.js";
import { clearPlatformCallerCheckerForTest, registerPlatformCallerCheckerFor } from "./platform-caller.js";

const mockInvokeAgentDoorTool = vi.hoisted(() => vi.fn());
const mockOpenAgentToolDoor = vi.hoisted(() => vi.fn());

vi.mock("../config/config.js", () => ({
  loadConfig: () => ({}),
}));

vi.mock("../config/sessions.js", () => ({
  resolveMainSessionKey: () => "agent:main:main",
}));

vi.mock("./agent-tool-door.js", () => ({
  openAgentToolDoor: (...args: unknown[]) => mockOpenAgentToolDoor(...args),
}));

vi.mock("./agent-tool-door-invoke.js", () => ({
  invokeAgentDoorTool: (...args: unknown[]) => mockInvokeAgentDoorTool(...args),
}));

const { handleToolsInvokeHttpRequest } = await import("./tools-invoke-http.js");

const EXCHANGED_JWT =
  "eyJhbGciOiJSUzI1NiIsInR5cCI6ImF0K2p3dCJ9.eyJzdWIiOiJvcmdhbml6YXRpb246b3JnLTEiLCJhY3QiOnsic3ViIjoicHJvZHVjdDpmb2xkIn19.c2lnbmF0dXJlX2ZpeHR1cmU"; // secret-scan-ok: inert fixture
const GATEWAY_TOKEN = "gw-shared-secret-token"; // secret-scan-ok: inert fixture

const GATEWAY_AUTH: ResolvedGatewayAuth = {
  mode: "token",
  token: GATEWAY_TOKEN,
  allowTailscale: false,
};

function makeJsonPostReq(token: string, body: unknown): IncomingMessage {
  const payload = JSON.stringify(body);
  const stream = Readable.from([payload]) as unknown as IncomingMessage;
  stream.method = "POST";
  stream.url = "/tools/invoke";
  stream.headers = {
    host: "127.0.0.1:18789",
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    "content-length": String(Buffer.byteLength(payload)),
  };
  stream.socket = { remoteAddress: "203.0.113.10" } as IncomingMessage["socket"];
  return stream;
}

function makeRes() {
  const headers = new Map<string, string>();
  let statusCode = 200;
  let body = "";
  const res = {
    get statusCode() {
      return statusCode;
    },
    set statusCode(code: number) {
      statusCode = code;
    },
    setHeader(name: string, value: string | string[]) {
      headers.set(name.toLowerCase(), Array.isArray(value) ? value.join(", ") : String(value));
    },
    getHeader(name: string) {
      return headers.get(name.toLowerCase());
    },
    end(chunk?: string) {
      if (chunk !== undefined) {
        body += String(chunk);
      }
    },
  } as unknown as ServerResponse;
  return {
    res,
    getStatus: () => statusCode,
    getJson: () => JSON.parse(body) as Record<string, unknown>,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  clearPlatformCallerCheckerForTest();
  mockOpenAgentToolDoor.mockReturnValue({
    ok: true,
    agentId: "main",
    tools: [{ name: "session_status" }],
  });
  mockInvokeAgentDoorTool.mockResolvedValue({ ok: true, result: { status: "ok" } });
});

afterEach(() => {
  clearPlatformCallerCheckerForTest();
});

describe("POST /tools/invoke with a software platform caller", () => {
  it("checks the write tier and invokes the tool with ownerAuthorized NOT set (false/absent), while gateway token sets ownerAuthorized true", async () => {
    const seen: PlatformCallerCheckInput[] = [];
    registerPlatformCallerCheckerFor("player-one-cloud", {
      check: async (input) => {
        seen.push(input);
        return { outcome: "allow", actor: "product:fold", expiresAtMs: Date.now() + 300_000 };
      },
    });

    const swSink = makeRes();
    const swHandled = await handleToolsInvokeHttpRequest(
      makeJsonPostReq(EXCHANGED_JWT, { tool: "session_status", args: {} }),
      swSink.res,
      { auth: GATEWAY_AUTH },
    );
    expect(swHandled).toBe(true);
    expect(swSink.getStatus()).toBe(200);
    expect(seen).toEqual([
      { token: EXCHANGED_JWT, transport: "http", route: "POST /tools/invoke", tier: "write" },
    ]);
    expect(mockInvokeAgentDoorTool).toHaveBeenCalledTimes(1);
    const swCall = mockInvokeAgentDoorTool.mock.calls[0]?.[0] as { ownerAuthorized?: boolean };
    expect(Boolean(swCall.ownerAuthorized)).toBe(false);

    mockInvokeAgentDoorTool.mockClear();
    const gwSink = makeRes();
    const gwHandled = await handleToolsInvokeHttpRequest(
      makeJsonPostReq(GATEWAY_TOKEN, { tool: "session_status", args: {} }),
      gwSink.res,
      { auth: GATEWAY_AUTH },
    );
    expect(gwHandled).toBe(true);
    expect(gwSink.getStatus()).toBe(200);
    const gwCall = mockInvokeAgentDoorTool.mock.calls[0]?.[0] as { ownerAuthorized?: boolean };
    expect(gwCall.ownerAuthorized).toBe(true);
  });
});
