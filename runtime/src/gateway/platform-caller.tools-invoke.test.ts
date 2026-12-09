import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OUTSIDE_TURN_ERROR_CODE, OUTSIDE_TURN_REFUSAL_MESSAGE } from "../agents/tools/policy/outside-turn-gate.js";
import { clearConfigCache, loadConfig } from "../config/config.js";
import { SessionStore, resolveStorePath } from "../config/sessions.js";
import type { PlatformCallerCheckInput } from "../plugins/host-apps-bridge.js";
import type { ResolvedGatewayAuth } from "./auth.js";
import {
  clearPlatformCallerCheckerForTest,
  PLATFORM_CALLER_OWN_SESSION_READ_REFUSAL_MESSAGE,
  registerPlatformCallerCheckerFor,
} from "./platform-caller.js";

const mockOpenAgentToolDoor = vi.hoisted(() => vi.fn());
const providersExecuteSpy = vi.hoisted(() => vi.fn(async () => ({ status: "ok", tool: "providers" })));
const toolsLoadExecuteSpy = vi.hoisted(() => vi.fn(async () => ({ status: "ok", tool: "tools_load" })));

vi.mock("./agent-tool-door.js", () => ({
  openAgentToolDoor: (...args: unknown[]) => mockOpenAgentToolDoor(...args),
}));

// Keep `agent-tool-door-invoke.js`, `runBeforeToolCallHook`, `outside-turn-gate.ts`,
// and `isPlatformCallerOwnedSessionKey` -> `SessionStore` REAL.
const { handleToolsInvokeHttpRequest } = await import("./tools-invoke-http.js");

const EXCHANGED_JWT =
  "eyJhbGciOiJSUzI1NiIsInR5cCI6ImF0K2p3dCJ9.eyJzdWIiOiJvcmdhbml6YXRpb246b3JnLTEiLCJhY3QiOnsic3ViIjoicHJvZHVjdDpmb2xkIn19.c2lnbmF0dXJlX2ZpeHR1cmU"; // secret-scan-ok: inert fixture
const GATEWAY_TOKEN = "gw-shared-secret-token"; // secret-scan-ok: inert fixture

const ACTOR_A = "product:fold";
const ACTOR_B = "product:other";
const MAIN_KEY = "agent:main:main";
const PUBLIC_AGENT_KEY = "agent:public-bot:main";
const OWN_KEY = "agent:main:software:own-tool-session-1";
const OTHER_ACTOR_KEY = "agent:main:software:other-actor-tool-session-1";
const MISSING_KEY = "agent:main:software:missing-tool-session-1";

const GATEWAY_AUTH: ResolvedGatewayAuth = {
  mode: "token",
  token: GATEWAY_TOKEN,
  allowTailscale: false,
};

function makeJsonPostReq(token: string, body: unknown, extraHeaders?: Record<string, string>): IncomingMessage {
  const payload = JSON.stringify(body);
  const stream = Readable.from([payload]) as unknown as IncomingMessage;
  stream.method = "POST";
  stream.url = "/tools/invoke";
  stream.headers = {
    host: "127.0.0.1:18789",
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    "content-length": String(Buffer.byteLength(payload)),
    ...extraHeaders,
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

let tmpDir: string;
let prevStateDir: string | undefined;
let prevConfigPath: string | undefined;

beforeEach(async () => {
  vi.clearAllMocks();
  clearPlatformCallerCheckerForTest();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-software-tools-invoke-"));
  prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
  prevConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
  process.env.PLAYER_ONE_STATE_DIR = tmpDir;
  const cfgPath = path.join(tmpDir, "config.json");
  fs.writeFileSync(cfgPath, JSON.stringify({}), "utf8");
  process.env.PLAYER_ONE_CONFIG_PATH = cfgPath;
  clearConfigCache();

  const cfg = loadConfig();
  const mainStore = resolveStorePath(cfg.session?.store, { agentId: "main" });
  const publicStore = resolveStorePath(cfg.session?.store, { agentId: "public-bot" });
  fs.mkdirSync(path.dirname(mainStore), { recursive: true });
  fs.mkdirSync(path.dirname(publicStore), { recursive: true });

  await SessionStore.upsert(mainStore, MAIN_KEY, {
    sessionId: "sess-main",
    updatedAt: Date.now(),
    messageOrigin: "operator",
    startedBy: "operator",
  });
  await SessionStore.upsert(publicStore, PUBLIC_AGENT_KEY, {
    sessionId: "sess-public-bot",
    updatedAt: Date.now(),
    messageOrigin: "operator",
    startedBy: "operator",
  });
  await SessionStore.upsert(mainStore, OWN_KEY, {
    sessionId: "sess-own-tool",
    updatedAt: Date.now(),
    messageOrigin: "api",
    startedBy: `software:${ACTOR_A}`,
  });
  await SessionStore.upsert(mainStore, OTHER_ACTOR_KEY, {
    sessionId: "sess-other-tool",
    updatedAt: Date.now(),
    messageOrigin: "api",
    startedBy: `software:${ACTOR_B}`,
  });

  mockOpenAgentToolDoor.mockReturnValue({
    ok: true,
    agentId: "main",
    tools: [
      {
        name: "providers",
        parameters: { type: "object", properties: {} },
        execute: providersExecuteSpy,
      },
      {
        name: "tools_load",
        parameters: { type: "object", properties: {} },
        execute: toolsLoadExecuteSpy,
      },
    ],
  });
});

afterEach(() => {
  clearPlatformCallerCheckerForTest();
  if (prevStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
  }
  if (prevConfigPath === undefined) {
    delete process.env.PLAYER_ONE_CONFIG_PATH;
  } else {
    process.env.PLAYER_ONE_CONFIG_PATH = prevConfigPath;
  }
  clearConfigCache();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("POST /tools/invoke with a software platform caller", () => {
  it("refuses omitted, main, operator, jailed/public-agent, missing, and other-actor sessionKeys with identical 403 manage-is-a-persons before openAgentToolDoor, and allows own software session", async () => {
    registerPlatformCallerCheckerFor("player-one-cloud", {
      check: async () => ({ outcome: "allow", actor: ACTOR_A, expiresAtMs: Date.now() + 300_000 }),
    });

    const invokeAsSoftware = async (body: Record<string, unknown>, extraHeaders?: Record<string, string>) => {
      const sink = makeRes();
      const handled = await handleToolsInvokeHttpRequest(makeJsonPostReq(EXCHANGED_JWT, body, extraHeaders), sink.res, {
        auth: GATEWAY_AUTH,
      });
      expect(handled).toBe(true);
      return { status: sink.getStatus(), body: sink.getJson() };
    };

    const refusedBodies: Array<[string, Record<string, unknown>]> = [
      ["omitted sessionKey", { tool: "tools_load", args: {} }],
      ["alias main", { tool: "tools_load", sessionKey: "main", args: {} }],
      ["agent:main:main", { tool: "tools_load", sessionKey: MAIN_KEY, args: {} }],
      ["jailed/public agent session", { tool: "tools_load", sessionKey: PUBLIC_AGENT_KEY, args: {} }],
      ["missing software session", { tool: "tools_load", sessionKey: MISSING_KEY, args: {} }],
      ["other software actor session", { tool: "tools_load", sessionKey: OTHER_ACTOR_KEY, args: {} }],
    ];

    const expectedBody = {
      error: {
        code: "manage-is-a-persons",
        type: "permission_error",
        message: PLATFORM_CALLER_OWN_SESSION_READ_REFUSAL_MESSAGE,
      },
    };
    for (const [label, body] of refusedBodies) {
      const res = await invokeAsSoftware(body);
      expect(res.status, label).toBe(403);
      expect(res.body, label).toEqual(expectedBody);
    }
    expect(mockOpenAgentToolDoor).not.toHaveBeenCalled();
    expect(toolsLoadExecuteSpy).not.toHaveBeenCalled();

    // Own stamped software session passes ownership check, strips outbound channel headers, and executes allowlisted tool.
    const ownAllowed = await invokeAsSoftware(
      { tool: "tools_load", sessionKey: OWN_KEY, args: {} },
      {
        "x-player-one-message-channel": "telegram",
        "x-player-one-to": "12345",
      },
    );
    expect(ownAllowed.status).toBe(200);
    expect(toolsLoadExecuteSpy).toHaveBeenCalledTimes(1);
    expect(mockOpenAgentToolDoor).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: OWN_KEY,
        messageChannel: undefined,
        accountId: undefined,
        agentTo: undefined,
        agentThreadId: undefined,
      }),
    );
  });

  it("refuses an owner/non-allowlisted tool on software's own session through #1081's real dispatch gate with 403 outside_turn, while the gateway token passes", async () => {
    const seen: PlatformCallerCheckInput[] = [];
    registerPlatformCallerCheckerFor("player-one-cloud", {
      check: async (input) => {
        seen.push(input);
        return { outcome: "allow", actor: ACTOR_A, expiresAtMs: Date.now() + 300_000 };
      },
    });

    const swSink = makeRes();
    const swHandled = await handleToolsInvokeHttpRequest(
      makeJsonPostReq(EXCHANGED_JWT, { tool: "providers", sessionKey: OWN_KEY, args: {} }),
      swSink.res,
      { auth: GATEWAY_AUTH },
    );
    expect(swHandled).toBe(true);
    expect(seen).toEqual([{ token: EXCHANGED_JWT, transport: "http", route: "POST /tools/invoke", tier: "write" }]);
    expect(swSink.getStatus()).toBe(403);
    expect(swSink.getJson()).toEqual({
      ok: false,
      error: {
        type: OUTSIDE_TURN_ERROR_CODE,
        message: OUTSIDE_TURN_REFUSAL_MESSAGE,
      },
    });
    expect(providersExecuteSpy).not.toHaveBeenCalled();

    const gwSink = makeRes();
    const gwHandled = await handleToolsInvokeHttpRequest(
      makeJsonPostReq(GATEWAY_TOKEN, { tool: "providers", args: {} }),
      gwSink.res,
      { auth: GATEWAY_AUTH },
    );
    expect(gwHandled).toBe(true);
    expect(gwSink.getStatus()).toBe(200);
    expect(providersExecuteSpy).toHaveBeenCalledTimes(1);
  });
});
