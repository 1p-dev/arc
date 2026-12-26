import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionStore, resolveStorePath } from "../../../config/sessions.js";
import type { ResolvedGatewayAuth } from "../../../gateway/auth.js";
import {
  clearPlatformCallerCheckerForTest,
  registerPlatformCallerCheckerFor,
} from "../../../gateway/platform-caller.js";
import { claimGatewayProcessOwnership } from "../../../infra/gateway-process-context.js";
import { closePlayerOneDb } from "../../../player-one-db/database.js";
import { markPublicAgent, resetPublicChatMarksForTests } from "../../../sessions/public-chat-marks.js";
import { runBeforeToolCallHook } from "../../pi-tools.before-tool-call.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "../../turn-origin.js";
import {
  checkOutsideTurnToolCall,
  holdRunInboundAttachmentPaths,
  OUTSIDE_TURN_ALLOWLIST,
  OUTSIDE_TURN_ERROR_CODE,
  OUTSIDE_TURN_REFUSAL_MESSAGE,
  resetRunInboundAttachmentPathsForTests,
} from "./outside-turn-gate.js";

const mockOpenAgentToolDoor = vi.hoisted(() => vi.fn());

vi.mock("../../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../config/config.js")>()),
  loadConfig: () => ({}),
}));

vi.mock("../../../config/sessions.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../config/sessions.js")>()),
  resolveMainSessionKey: () => "agent:main:main",
}));

vi.mock("../../../gateway/agent-tool-door.js", () => ({
  openAgentToolDoor: (...args: unknown[]) => mockOpenAgentToolDoor(...args),
}));

const { handleToolsInvokeHttpRequest } = await import("../../../gateway/tools-invoke-http.js");

const ownershipKey = Symbol.for("player-one.gatewayProcessOwnership");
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

let tmpDir = "";
let prevStateDir: string | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  clearPlatformCallerCheckerForTest();
  resetRunTurnOriginsForTest();
  resetRunInboundAttachmentPathsForTests();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "outside-gate-api-"));
  prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = tmpDir;
  claimGatewayProcessOwnership();
  closePlayerOneDb();
  resetPublicChatMarksForTests();
  markPublicAgent({ agentId: "pubbot" });
});

afterEach(() => {
  clearPlatformCallerCheckerForTest();
  resetRunTurnOriginsForTest();
  resetRunInboundAttachmentPathsForTests();
  closePlayerOneDb();
  resetPublicChatMarksForTests();
  delete (globalThis as Record<symbol, unknown>)[ownershipKey];
  if (prevStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("outside-turn-gate: no agentId bypass for api-origin turns (T-b491e53fd0ad)", () => {
  it("refuses sessions_history, sessions_send, sessions_spawn and other non-allowlisted tools on an api turn for a public-marked non-sandboxed agent", async () => {
    const sessionKey = "agent:pubbot:software:probe";
    holdRunTurnOrigin("run-api-pubbot", { origin: "api", passedOn: false }, sessionKey);

    for (const toolName of [
      "sessions_history",
      "oc_sessions_history",
      "sessions_send",
      "oc_sessions_send",
      "sessions_spawn",
      "oc_sessions_spawn",
      "sessions_list",
      "oc_sessions_list",
      "read",
      "exec",
      "memory_search",
    ]) {
      expect(
        checkOutsideTurnToolCall({
          toolName,
          params: { sessionKey: "agent:main:main" },
          agentId: "pubbot",
          sessionKey,
          runId: "run-api-pubbot",
          sandboxed: false,
        }),
        `check:${toolName}`,
      ).toEqual({
        allowed: false,
        code: OUTSIDE_TURN_ERROR_CODE,
        reason: OUTSIDE_TURN_REFUSAL_MESSAGE,
      });

      const outcome = await runBeforeToolCallHook({
        toolName,
        params: { sessionKey: "agent:main:main" },
        ctx: {
          agentId: "pubbot",
          sessionKey,
          runId: "run-api-pubbot",
          sandboxed: false,
        },
      });
      expect(outcome, `hook:${toolName}`).toEqual({
        blocked: true,
        code: OUTSIDE_TURN_ERROR_CODE,
        reason: OUTSIDE_TURN_REFUSAL_MESSAGE,
      });
    }

    // Direct dispatch via turnOrigin (no runId) and passed-on api turns are refused too.
    expect(
      checkOutsideTurnToolCall({
        toolName: "oc_sessions_history",
        params: { sessionKey: "agent:main:main" },
        agentId: "pubbot",
        sessionKey,
        turnOrigin: { origin: "api", passedOn: true },
        sandboxed: false,
      }),
    ).toEqual({
      allowed: false,
      code: OUTSIDE_TURN_ERROR_CODE,
      reason: OUTSIDE_TURN_REFUSAL_MESSAGE,
    });

    // Outside-turn allowlisted tools still pass this gate.
    for (const allowed of OUTSIDE_TURN_ALLOWLIST) {
      expect(
        checkOutsideTurnToolCall({
          toolName: allowed,
          agentId: "pubbot",
          sessionKey,
          runId: "run-api-pubbot",
          sandboxed: false,
        }),
        `allowlist:${allowed}`,
      ).toEqual({ allowed: true });
    }
  });

  it("refuses non-allowlisted tools on an api turn for a sandboxed agent and for engram", () => {
    holdRunTurnOrigin("run-api-sandboxed", { origin: "api", passedOn: false }, "agent:sandbox-helper:software:1");
    holdRunTurnOrigin("run-api-engram", { origin: "api", passedOn: false }, "agent:engram:software:1");

    for (const toolName of [
      "sessions_history",
      "oc_sessions_history",
      "sessions_send",
      "sessions_spawn",
      "exec",
      "read",
    ]) {
      expect(
        checkOutsideTurnToolCall({
          toolName,
          params: { sessionKey: "agent:main:main" },
          agentId: "sandbox-helper",
          sessionKey: "agent:sandbox-helper:software:1",
          runId: "run-api-sandboxed",
          sandboxed: true,
        }),
        `sandboxed:${toolName}`,
      ).toEqual({
        allowed: false,
        code: OUTSIDE_TURN_ERROR_CODE,
        reason: OUTSIDE_TURN_REFUSAL_MESSAGE,
      });

      expect(
        checkOutsideTurnToolCall({
          toolName,
          params: { sessionKey: "agent:main:main" },
          agentId: "engram",
          sessionKey: "agent:engram:software:1",
          runId: "run-api-engram",
        }),
        `engram:${toolName}`,
      ).toEqual({
        allowed: false,
        code: OUTSIDE_TURN_ERROR_CODE,
        reason: OUTSIDE_TURN_REFUSAL_MESSAGE,
      });
    }
  });

  it("preserves non-api outside turn bypass for currently sandboxed and engram agents, while keeping unjailed public-marked agents gated per #1154", () => {
    holdRunTurnOrigin("run-contact-pubbot", { origin: "contact", passedOn: false }, "agent:pubbot:telegram:direct:7");
    holdRunTurnOrigin(
      "run-direct-sandboxed",
      { origin: "direct", passedOn: false },
      "agent:sandbox-helper:telegram:direct:7",
    );
    holdRunTurnOrigin("run-cron-engram", { origin: "cron", passedOn: false }, "agent:engram:cron:1");

    // Sticky public mark alone no longer bypasses the gate when unjailed (#1154).
    expect(
      checkOutsideTurnToolCall({
        toolName: "read",
        agentId: "pubbot",
        sessionKey: "agent:pubbot:telegram:direct:7",
        runId: "run-contact-pubbot",
        sandboxed: false,
      }),
    ).toEqual({
      allowed: false,
      code: OUTSIDE_TURN_ERROR_CODE,
      reason: OUTSIDE_TURN_REFUSAL_MESSAGE,
    });

    // Currently sandboxed agent (even if also public-marked) still keeps non-api outside-turn tools.
    expect(
      checkOutsideTurnToolCall({
        toolName: "read",
        agentId: "pubbot",
        sessionKey: "agent:pubbot:telegram:direct:7",
        runId: "run-contact-pubbot",
        sandboxed: true,
      }),
    ).toEqual({ allowed: true });

    expect(
      checkOutsideTurnToolCall({
        toolName: "read",
        agentId: "sandbox-helper",
        sessionKey: "agent:sandbox-helper:telegram:direct:7",
        runId: "run-direct-sandboxed",
        sandboxed: true,
      }),
    ).toEqual({ allowed: true });

    expect(
      checkOutsideTurnToolCall({
        toolName: "read",
        agentId: "engram",
        sessionKey: "agent:engram:cron:1",
        runId: "run-cron-engram",
      }),
    ).toEqual({ allowed: true });
  });

  it("refuses POST /tools/invoke from a software platform caller on its owned software session with outside_turn", async () => {
    const ownSoftwareSessionKey = "agent:main:software:probe";
    const mainStore = resolveStorePath(undefined, { agentId: "main" });
    fs.mkdirSync(path.dirname(mainStore), { recursive: true });
    await SessionStore.upsert(mainStore, ownSoftwareSessionKey, {
      sessionId: "sess-sw-probe",
      updatedAt: Date.now(),
      messageOrigin: "api",
      startedBy: "software:product:fold",
    });

    const historySpy = vi.fn(async () => ({ messages: [{ role: "user", text: "operator secret" }] }));
    mockOpenAgentToolDoor.mockReturnValue({
      ok: true,
      agentId: "main",
      tools: [
        {
          name: "oc_sessions_history",
          parameters: { type: "object", properties: { sessionKey: { type: "string" } } },
          execute: historySpy,
        },
      ],
    });
    registerPlatformCallerCheckerFor("player-one-cloud", {
      check: async () => ({ outcome: "allow", actor: "product:fold", expiresAtMs: Date.now() + 300_000 }),
    });

    const swSink = makeRes();
    const handled = await handleToolsInvokeHttpRequest(
      makeJsonPostReq(EXCHANGED_JWT, {
        tool: "oc_sessions_history",
        sessionKey: ownSoftwareSessionKey,
        args: { sessionKey: "agent:main:main" },
      }),
      swSink.res,
      { auth: GATEWAY_AUTH },
    );
    expect(handled).toBe(true);
    expect(swSink.getStatus()).toBe(403);
    expect(swSink.getJson()).toEqual({
      ok: false,
      error: {
        type: OUTSIDE_TURN_ERROR_CODE,
        message: OUTSIDE_TURN_REFUSAL_MESSAGE,
      },
    });
    expect(historySpy).not.toHaveBeenCalled();
    expect(mockOpenAgentToolDoor).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: ownSoftwareSessionKey,
        turn: {
          senderIsOwner: false,
          operatorDeviceTurn: { origin: { origin: "api", passedOn: false } },
        },
      }),
    );

    // Control: operator gateway token still succeeds.
    const gwSink = makeRes();
    await handleToolsInvokeHttpRequest(
      makeJsonPostReq(GATEWAY_TOKEN, {
        tool: "oc_sessions_history",
        sessionKey: ownSoftwareSessionKey,
        args: { sessionKey: "agent:main:main" },
      }),
      gwSink.res,
      { auth: GATEWAY_AUTH },
    );
    expect(gwSink.getStatus()).toBe(200);
    expect(historySpy).toHaveBeenCalledTimes(1);
  });
});

describe("outside-turn-gate: exact inbound attachment read grants on api-origin turns", () => {
  it("allows read for an attached picture on an api turn and refuses sibling files, links, other tools, later turns, and helpers", () => {
    const ws = fs.realpathSync(fs.mkdtempSync(path.join(tmpDir, "api-own-ws-")));
    const otherDir = fs.realpathSync(fs.mkdtempSync(path.join(tmpDir, "api-outside-")));
    fs.mkdirSync(path.join(ws, "attachments"), { recursive: true });
    const attached = path.join(ws, "attachments", "shot.png");
    const sibling = path.join(ws, "attachments", "other.png");
    const secret = path.join(otherDir, "secret.txt");
    const linkToSibling = path.join(ws, "attachments", "link-sibling.png");
    const linkToSecret = path.join(ws, "attachments", "link-secret.png");
    fs.writeFileSync(attached, "png-bytes");
    fs.writeFileSync(sibling, "sibling-secret");
    fs.writeFileSync(secret, "host-secret");
    fs.symlinkSync(sibling, linkToSibling);
    fs.symlinkSync(secret, linkToSecret);

    const sessionKey = "agent:alpha:aa:reply-target";
    const runId = "run-api-inbox-reply-1";
    holdRunTurnOrigin(runId, { origin: "api", passedOn: true }, sessionKey);
    const release = holdRunInboundAttachmentPaths(runId, ws, undefined, [
      {
        workspaceId: "ws-alpha",
        workspaceRoot: ws,
        relativePath: "attachments/shot.png",
        realPath: attached,
      },
    ]);
    try {
      // Exact attached picture is allowed for both unjailed and jailed agents.
      expect(
        checkOutsideTurnToolCall({
          toolName: "read",
          params: { path: "attachments/shot.png" },
          agentId: "alpha",
          sessionKey,
          runId,
          sandboxed: false,
        }),
      ).toEqual({ allowed: true });
      expect(
        checkOutsideTurnToolCall({
          toolName: "read",
          params: { path: "attachments/shot.png" },
          agentId: "alpha",
          sessionKey,
          runId,
          sandboxed: true,
        }),
      ).toEqual({ allowed: true });

      // Sibling file, links, traversal, and host paths are all refused.
      const linkDir = path.join(ws, "linked-attachments");
      fs.symlinkSync(path.join(ws, "attachments"), linkDir);
      for (const badPath of [
        "attachments/other.png",
        "attachments/link-sibling.png",
        "attachments/link-secret.png",
        "attachments/../../secret.txt",
        path.join(linkDir, "shot.png"),
        secret,
      ]) {
        expect(
          checkOutsideTurnToolCall({
            toolName: "read",
            params: { path: badPath },
            agentId: "alpha",
            sessionKey,
            runId,
            sandboxed: false,
          }),
          `badPath:${badPath}`,
        ).toEqual({
          allowed: false,
          code: OUTSIDE_TURN_ERROR_CODE,
          reason: OUTSIDE_TURN_REFUSAL_MESSAGE,
        });
      }

      // No list, search, write, or other non-allowlisted tool is opened.
      for (const toolName of [
        "workspace_list_files",
        "workspace_search",
        "workspace_write_file",
        "memory_search",
        "exec",
      ]) {
        expect(
          checkOutsideTurnToolCall({
            toolName,
            params: { workspaceId: "ws-alpha", path: "attachments/shot.png" },
            agentId: "alpha",
            sessionKey,
            runId,
          }),
          `tool:${toolName}`,
        ).toEqual({
          allowed: false,
          code: OUTSIDE_TURN_ERROR_CODE,
          reason: OUTSIDE_TURN_REFUSAL_MESSAGE,
        });
      }

      // Another turn or a helper run cannot use this turn's grant.
      holdRunTurnOrigin("run-api-helper", { origin: "api", passedOn: true }, "agent:helper:subagent:1");
      expect(
        checkOutsideTurnToolCall({
          toolName: "read",
          params: { path: "attachments/shot.png" },
          agentId: "helper",
          sessionKey: "agent:helper:subagent:1",
          runId: "run-api-helper",
        }),
      ).toEqual({
        allowed: false,
        code: OUTSIDE_TURN_ERROR_CODE,
        reason: OUTSIDE_TURN_REFUSAL_MESSAGE,
      });
    } finally {
      release();
    }

    // After the turn ends (release), the same runId can no longer read the file.
    expect(
      checkOutsideTurnToolCall({
        toolName: "read",
        params: { path: "attachments/shot.png" },
        agentId: "alpha",
        sessionKey,
        runId,
      }),
    ).toEqual({
      allowed: false,
      code: OUTSIDE_TURN_ERROR_CODE,
      reason: OUTSIDE_TURN_REFUSAL_MESSAGE,
    });

    // If a file is swapped for a symlink before holdRunInboundAttachmentPaths runs, neither rawPaths nor
    // workspaceFileGrants grants read access to the symlink's target.
    const runSwapped = "run-api-swapped-link";
    holdRunTurnOrigin(runSwapped, { origin: "api", passedOn: true }, sessionKey);
    const releaseSwapped = holdRunInboundAttachmentPaths(
      runSwapped,
      ws,
      ["attachments/link-secret.png"],
      [
        {
          workspaceId: "ws-alpha",
          workspaceRoot: ws,
          relativePath: "attachments/link-secret.png",
          realPath: linkToSecret,
        },
      ],
    );
    try {
      expect(
        checkOutsideTurnToolCall({
          toolName: "read",
          params: { path: secret },
          agentId: "alpha",
          sessionKey,
          runId: runSwapped,
        }),
      ).toEqual({
        allowed: false,
        code: OUTSIDE_TURN_ERROR_CODE,
        reason: OUTSIDE_TURN_REFUSAL_MESSAGE,
      });
    } finally {
      releaseSwapped();
    }
  });

  it("allows workspace_read_file strictly for an exact attached file in another project workspace, refusing siblings, links, Memory Spaces, and other tools", () => {
    const ownWs = fs.realpathSync(fs.mkdtempSync(path.join(tmpDir, "api-own-")));
    const sharedWs = fs.realpathSync(fs.mkdtempSync(path.join(tmpDir, "api-shared-")));
    fs.mkdirSync(path.join(sharedWs, "designs"), { recursive: true });
    const attached = path.join(sharedWs, "designs", "shot.png");
    const sibling = path.join(sharedWs, "designs", "other.png");
    const link = path.join(sharedWs, "designs", "link.png");
    fs.writeFileSync(attached, "png-bytes");
    fs.writeFileSync(sibling, "other-secret");
    fs.symlinkSync(sibling, link);

    const sessionKey = "agent:alpha:aa:reply-target";
    const runId = "run-api-cross-ws-1";
    holdRunTurnOrigin(runId, { origin: "api", passedOn: true }, sessionKey);
    const release = holdRunInboundAttachmentPaths(runId, ownWs, undefined, [
      {
        workspaceId: "ws-shared",
        workspaceRoot: sharedWs,
        relativePath: "designs/shot.png",
        realPath: attached,
      },
    ]);
    try {
      expect(
        checkOutsideTurnToolCall({
          toolName: "workspace_read_file",
          params: { workspaceId: "ws-shared", path: "designs/shot.png" },
          agentId: "alpha",
          sessionKey,
          runId,
        }),
      ).toEqual({ allowed: true });

      // Sibling file, symlink, traversal, Memory Space, wrong/missing workspaceId all refused.
      for (const badParams of [
        { workspaceId: "ws-shared", path: "designs/other.png" },
        { workspaceId: "ws-shared", path: "designs/link.png" },
        { workspaceId: "ws-shared", path: "designs/../designs/other.png" },
        { workspaceId: "ws-shared", path: "designs/shot.png", memorySpace: "div-arc-ui" },
        { workspaceId: "ws-other", path: "designs/shot.png" },
        { path: "designs/shot.png" },
      ]) {
        expect(
          checkOutsideTurnToolCall({
            toolName: "workspace_read_file",
            params: badParams,
            agentId: "alpha",
            sessionKey,
            runId,
          }),
          JSON.stringify(badParams),
        ).toEqual({
          allowed: false,
          code: OUTSIDE_TURN_ERROR_CODE,
          reason: OUTSIDE_TURN_REFUSAL_MESSAGE,
        });
      }

      // List and search on the shared workspace remain refused.
      for (const toolName of ["workspace_list_files", "workspace_search", "workspace_write_file"]) {
        expect(
          checkOutsideTurnToolCall({
            toolName,
            params: { workspaceId: "ws-shared", path: "designs" },
            agentId: "alpha",
            sessionKey,
            runId,
          }),
          toolName,
        ).toEqual({
          allowed: false,
          code: OUTSIDE_TURN_ERROR_CODE,
          reason: OUTSIDE_TURN_REFUSAL_MESSAGE,
        });
      }
    } finally {
      release();
    }
  });
});
