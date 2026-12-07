import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../../config/config.js";
import { invokeAgentDoorTool } from "../../../gateway/agent-tool-door-invoke.js";
import { UNKNOWN_TURN_USE_CONTEXT } from "../../../sessions/turn-use-context.js";
import { splitSdkTools } from "../../pi-embedded-runner/tool-split.js";
import { toToolDefinitions } from "../../pi-tool-definition-adapter.js";
import { runBeforeToolCallHook, wrapToolWithBeforeToolCallHook } from "../../pi-tools.before-tool-call.js";
import { holdRunTurnOrigin, readTurnOrigin, resetRunTurnOriginsForTest } from "../../turn-origin.js";
import type { AnyAgentTool } from "../common.js";
import {
  checkOutsideTurnToolCall,
  isToolAllowedOnOutsideTurn,
  OUTSIDE_TURN_ALLOWLIST,
  OUTSIDE_TURN_ERROR_CODE,
  OUTSIDE_TURN_REFUSAL_MESSAGE,
  turnOriginHasOwnerFlag,
} from "./outside-turn-gate.js";

afterEach(() => {
  resetRunTurnOriginsForTest();
});

function makeStubTool(name: string): { tool: AnyAgentTool; spy: ReturnType<typeof vi.fn> } {
  const spy = vi.fn(async () => ({
    content: [{ type: "text" as const, text: JSON.stringify({ status: "ok", tool: name }) }],
    details: { status: "ok", tool: name },
  }));
  const tool = {
    name,
    label: name,
    description: `stub ${name}`,
    parameters: { type: "object", properties: {} },
    execute: spy,
  } as unknown as AnyAgentTool;
  return { tool, spy };
}

describe("outside-turn-gate policy", () => {
  it("pins exact wording and code with no leaked policy/account/setting words", () => {
    expect(OUTSIDE_TURN_REFUSAL_MESSAGE).toBe("This isn't available for other people's chats.");
    expect(OUTSIDE_TURN_ERROR_CODE).toBe("outside_turn");
  });

  it("allows every allowlisted tool and its oc_ alias on outside turns", () => {
    for (const tool of OUTSIDE_TURN_ALLOWLIST) {
      expect(isToolAllowedOnOutsideTurn(tool), tool).toBe(true);
      expect(isToolAllowedOnOutsideTurn(`oc_${tool}`), `oc_${tool}`).toBe(true);
    }
    for (const blocked of [
      "exec",
      "bash",
      "write",
      "edit",
      "providers",
      "site_admin",
      "voice_setup",
      "hosting",
      "cli_mirror",
      "operator_channel_config",
      "operator_notes",
      "machines",
      "mcp_github_create_issue",
      "flow_runs_start",
    ]) {
      expect(isToolAllowedOnOutsideTurn(blocked), blocked).toBe(false);
    }
  });

  it("requires positively inside operator origin without sessionRefused", () => {
    expect(turnOriginHasOwnerFlag({ origin: "operator", passedOn: false })).toBe(true);
    expect(turnOriginHasOwnerFlag({ origin: "operator", passedOn: true })).toBe(true);
    expect(turnOriginHasOwnerFlag({ origin: "operator", passedOn: false, doorDefault: true })).toBe(false);
    expect(turnOriginHasOwnerFlag({ origin: "operator", passedOn: false, unreadable: true })).toBe(false);
    expect(turnOriginHasOwnerFlag({ origin: "operator", passedOn: false, sessionRefused: true })).toBe(false);
    expect(turnOriginHasOwnerFlag({ origin: "contact", passedOn: false })).toBe(false);
    expect(turnOriginHasOwnerFlag({ origin: "hook", passedOn: false })).toBe(false);
    expect(turnOriginHasOwnerFlag({ origin: "cron", passedOn: false })).toBe(false);
    expect(turnOriginHasOwnerFlag({ passedOn: true })).toBe(false);
  });

  it("leaves sandboxed agents to their own jail unchanged", () => {
    holdRunTurnOrigin("run-sandboxed-outside", { origin: "contact", passedOn: false });
    expect(
      checkOutsideTurnToolCall({
        toolName: "exec",
        runId: "run-sandboxed-outside",
        sandboxed: true,
      }),
    ).toEqual({ allowed: true });
  });
});

describe("dispatch enforcement on the hook path and bundled MCP adapter path", () => {
  it("refuses non-allowlisted tools on an outside turn with exact text and code, and lets allowlisted tools run", async () => {
    holdRunTurnOrigin("run-outside-1", { origin: "contact", passedOn: false }, "agent:main:telegram:default:direct:42");

    const blocked = await runBeforeToolCallHook({
      toolName: "exec",
      params: { command: "id" },
      ctx: {
        agentId: "main",
        sessionKey: "agent:main:telegram:default:direct:42",
        runId: "run-outside-1",
      },
    });
    expect(blocked).toEqual({
      blocked: true,
      code: OUTSIDE_TURN_ERROR_CODE,
      reason: OUTSIDE_TURN_REFUSAL_MESSAGE,
    });

    const allowed = await runBeforeToolCallHook({
      toolName: "teammate",
      params: { message: "hi" },
      ctx: {
        agentId: "main",
        sessionKey: "agent:main:telegram:default:direct:42",
        runId: "run-outside-1",
      },
    });
    expect(allowed).toEqual({ blocked: false, params: { message: "hi" } });
  });

  it("refuses an unwrapped bundled MCP tool via splitSdkTools -> toToolDefinitions when hookContext carries an outside run", async () => {
    holdRunTurnOrigin(
      "run-outside-mcp",
      { origin: "contact", passedOn: false },
      "agent:main:telegram:default:direct:7",
    );
    const { tool: bundledMcpTool, spy } = makeStubTool("mcp_linear_create_issue");

    const { customTools } = splitSdkTools({
      tools: [bundledMcpTool],
      sandboxEnabled: false,
      hookContext: {
        agentId: "main",
        sessionKey: "agent:main:telegram:default:direct:7",
        runId: "run-outside-mcp",
        enforceOutsideTurnGate: true,
      },
    });
    const result = (await customTools[0]!.execute("call-mcp-1", { title: "x" }, undefined, undefined, undefined)) as {
      details?: Record<string, unknown>;
    };
    expect(spy).not.toHaveBeenCalled();
    expect(result.details?.error).toBe(OUTSIDE_TURN_REFUSAL_MESSAGE);
    expect(result.details?.code).toBe(OUTSIDE_TURN_ERROR_CODE);
    expect(result.details?.refusal).toBe(true);
  });

  it("allows a bundled MCP tool via splitSdkTools -> toToolDefinitions on an operator turn", async () => {
    holdRunTurnOrigin("run-inside-mcp", { origin: "operator", passedOn: false }, "agent:main:main");
    const { tool: bundledMcpTool, spy } = makeStubTool("mcp_linear_create_issue");

    const { customTools } = splitSdkTools({
      tools: [bundledMcpTool],
      sandboxEnabled: false,
      hookContext: {
        agentId: "main",
        sessionKey: "agent:main:main",
        runId: "run-inside-mcp",
        enforceOutsideTurnGate: true,
      },
    });
    const result = (await customTools[0]!.execute("call-mcp-2", { title: "ok" }, undefined, undefined, undefined)) as {
      details?: Record<string, unknown>;
    };
    expect(spy).toHaveBeenCalledTimes(1);
    expect(result.details?.status).toBe("ok");
  });

  it("allows operator voice chat turns and refuses remote_peer turns in a voice session", async () => {
    const voiceSession = "agent:main:voice:chat-1";
    const opTurn = readTurnOrigin({
      sessionKey: voiceSession,
      messageProvider: "webchat",
      senderIsOwner: true,
      ownerAuthoritySource: "connection",
      inputProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
    });
    holdRunTurnOrigin("run-voice-op", opTurn, voiceSession);

    const remoteTurn = readTurnOrigin({
      sessionKey: voiceSession,
      senderIsOwner: false,
      inputProvenance: { kind: "inter_session", sourceChannel: "player-one-mcp", origin: "remote" },
    });
    holdRunTurnOrigin("run-voice-remote", remoteTurn, voiceSession);

    const { tool: providersTool, spy } = makeStubTool("providers");
    const opDef = toToolDefinitions([
      wrapToolWithBeforeToolCallHook(providersTool, {
        agentId: "main",
        sessionKey: voiceSession,
        runId: "run-voice-op",
      }),
    ])[0]!;
    const remoteDef = toToolDefinitions([
      wrapToolWithBeforeToolCallHook(providersTool, {
        agentId: "main",
        sessionKey: voiceSession,
        runId: "run-voice-remote",
      }),
    ])[0]!;

    const okRes = (await opDef.execute("c1", {}, undefined, undefined, undefined)) as {
      details?: Record<string, unknown>;
    };
    expect(okRes.details?.status).toBe("ok");
    expect(spy).toHaveBeenCalledTimes(1);

    const badRes = (await remoteDef.execute("c2", {}, undefined, undefined, undefined)) as {
      details?: Record<string, unknown>;
    };
    expect(badRes.details?.error).toBe(OUTSIDE_TURN_REFUSAL_MESSAGE);
    expect(badRes.details?.code).toBe(OUTSIDE_TURN_ERROR_CODE);
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe("dispatch enforcement on the external tool door (agent-tool-door-invoke)", () => {
  const cfg = {} as PlayerOneConfig;

  it("refuses an outside door call (no owner auth, outside useContext) with exact text and code outside_turn", async () => {
    const { tool, spy } = makeStubTool("providers");
    const outcome = await invokeAgentDoorTool({
      cfg,
      tool,
      agentId: "main",
      sessionKey: "agent:claude:acp:contact-session",
      args: {},
      toolCallId: "door-outside-1",
      useContext: UNKNOWN_TURN_USE_CONTEXT,
    });
    expect(spy).not.toHaveBeenCalled();
    expect(outcome).toEqual({
      ok: false,
      status: 403,
      error: {
        type: OUTSIDE_TURN_ERROR_CODE,
        message: OUTSIDE_TURN_REFUSAL_MESSAGE,
      },
    });
  });

  it("allows an owner-authorized /tools/invoke door call", async () => {
    const { tool, spy } = makeStubTool("providers");
    const outcome = await invokeAgentDoorTool({
      cfg,
      tool,
      agentId: "main",
      sessionKey: "agent:main:main",
      args: {},
      toolCallId: "door-http-owner-1",
      ownerAuthorized: true,
    });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(outcome.ok).toBe(true);
  });

  it("allows an MCP door call with inside useContext (operator session / mcp.owner)", async () => {
    const { tool, spy } = makeStubTool("providers");
    const outcome = await invokeAgentDoorTool({
      cfg,
      tool,
      agentId: "main",
      sessionKey: "agent:claude:acp:operator-session",
      args: {},
      toolCallId: "door-mcp-inside-1",
      useContext: { unattended: false, outside: false },
    });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(outcome.ok).toBe(true);
  });
});
