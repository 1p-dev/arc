import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../../config/config.js";
import { invokeAgentDoorTool } from "../../../gateway/agent-tool-door-invoke.js";
import { claimGatewayProcessOwnership } from "../../../infra/gateway-process-context.js";
import { closePlayerOneDb } from "../../../player-one-db/database.js";
import { markPublicAgent, resetPublicChatMarksForTests } from "../../../sessions/public-chat-marks.js";
import { UNKNOWN_TURN_USE_CONTEXT } from "../../../sessions/turn-use-context.js";
import { splitSdkTools } from "../../pi-embedded-runner/tool-split.js";
import { toToolDefinitions } from "../../pi-tool-definition-adapter.js";
import { runBeforeToolCallHook, wrapToolWithBeforeToolCallHook } from "../../pi-tools.before-tool-call.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../../policy/local-resource-principal.js";
import { holdRunTurnOrigin, readTurnOrigin, resetRunTurnOriginsForTest } from "../../turn-origin.js";
import type { AnyAgentTool } from "../common.js";
import { createOperatorNotesTool } from "../operator-notes.js";
import {
  checkOutsideTurnToolCall,
  holdRunInboundAttachmentPaths,
  isToolAllowedOnOutsideTurn,
  OUTSIDE_TURN_ALLOWLIST,
  OUTSIDE_TURN_ERROR_CODE,
  OUTSIDE_TURN_REFUSAL_MESSAGE,
  resetRunInboundAttachmentPathsForTests,
  turnOriginHasOwnerFlag,
} from "./outside-turn-gate.js";

const ownershipKey = Symbol.for("player-one.gatewayProcessOwnership");
const NO_CTX = undefined as unknown as Parameters<ReturnType<typeof toToolDefinitions>[number]["execute"]>[4];

afterEach(() => {
  resetRunTurnOriginsForTest();
  resetRunInboundAttachmentPathsForTests();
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

  it("allows only the 8 allowlisted tools (and oc_ aliases) and refuses read/memory/context_search and host tools", () => {
    expect([...OUTSIDE_TURN_ALLOWLIST].toSorted()).toEqual(
      [
        "operator_ask",
        "operator_notify",
        "skills_load",
        "teammate",
        "teammate_send",
        "tools_load",
        "web_fetch",
        "web_search",
      ].toSorted(),
    );
    for (const tool of OUTSIDE_TURN_ALLOWLIST) {
      expect(isToolAllowedOnOutsideTurn(tool), tool).toBe(true);
      expect(isToolAllowedOnOutsideTurn(`oc_${tool}`), `oc_${tool}`).toBe(true);
    }
    for (const blocked of [
      "read",
      "memory_search",
      "memory_get",
      "context_search",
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

  it("refuses read, memory_search, memory_get and context_search on an outside turn with the exact reason only", async () => {
    holdRunTurnOrigin("run-outside-dropped", { origin: "contact", passedOn: false }, "agent:main:telegram:direct:7");
    for (const toolName of ["read", "memory_search", "memory_get", "context_search"]) {
      const outcome = await runBeforeToolCallHook({
        toolName,
        params: {},
        ctx: { agentId: "main", sessionKey: "agent:main:telegram:direct:7", runId: "run-outside-dropped" },
      });
      expect(outcome, toolName).toEqual({
        blocked: true,
        code: OUTSIDE_TURN_ERROR_CODE,
        reason: OUTSIDE_TURN_REFUSAL_MESSAGE,
      });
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

  it("bypasses the gate only while an agent is sandboxed now, never from a sticky public_agent_marks row alone (T-1209)", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "public-agent-gate-"));
    const prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    const prevConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
    try {
      const configPath = path.join(tmpDir, "1p.json");
      fs.writeFileSync(
        configPath,
        JSON.stringify({
          agents: {
            list: [
              { id: "main" },
              { id: "jailed-support", sandbox: { mode: "all" } },
              { id: "unjailed-support", sandbox: { mode: "off" } },
              { id: "non-main-agent", sandbox: { mode: "non-main" } },
            ],
          },
        }),
      );
      process.env.PLAYER_ONE_STATE_DIR = tmpDir;
      process.env.PLAYER_ONE_CONFIG_PATH = configPath;
      invalidateAgentLocalResourcePrincipalCache();
      claimGatewayProcessOwnership();
      closePlayerOneDb();
      resetPublicChatMarksForTests();
      // Both agents were once public/jailed and retain sticky public_agent_marks rows.
      markPublicAgent({ agentId: "jailed-support" });
      markPublicAgent({ agentId: "unjailed-support" });

      holdRunTurnOrigin("run-sandboxed-outside", { origin: "contact", passedOn: false });
      for (const toolName of [
        "read",
        "memory_search",
        "memory_get",
        "context_search",
        "oc_sessions_history",
        "oc_sessions_list",
        "oc_sessions_send",
        "oc_sessions_spawn",
      ]) {
        // Currently sandboxed run (explicit sandboxed=true) keeps its jail unchanged.
        expect(
          checkOutsideTurnToolCall({
            toolName,
            agentId: "sandbox-helper",
            runId: "run-sandboxed-outside",
            sandboxed: true,
          }),
          `sandboxed-flag:${toolName}`,
        ).toEqual({ allowed: true });

        // Currently jailed public agent (sandbox.mode="all", even when sandboxed flag omitted) keeps its jail unchanged.
        expect(
          checkOutsideTurnToolCall({
            toolName,
            agentId: "jailed-support",
            runId: "run-sandboxed-outside",
          }),
          `jailed-public:${toolName}`,
        ).toEqual({ allowed: true });

        // Once-public agent that is now unjailed gets the outside allowlist: sticky mark does NOT bypass the gate.
        expect(
          checkOutsideTurnToolCall({
            toolName,
            agentId: "unjailed-support",
            runId: "run-sandboxed-outside",
          }),
          `unjailed-public:${toolName}`,
        ).toEqual({
          allowed: false,
          code: OUTSIDE_TURN_ERROR_CODE,
          reason: OUTSIDE_TURN_REFUSAL_MESSAGE,
        });

        // Explicit sandboxed=false (e.g. an unsandboxed main session of a non-main agent) never bypasses the gate.
        expect(
          checkOutsideTurnToolCall({
            toolName,
            agentId: "non-main-agent",
            runId: "run-sandboxed-outside",
            sandboxed: false,
          }),
          `explicit-unsandboxed:${toolName}`,
        ).toEqual({
          allowed: false,
          code: OUTSIDE_TURN_ERROR_CODE,
          reason: OUTSIDE_TURN_REFUSAL_MESSAGE,
        });

        // Unmarked main agent is still refused on an outside turn.
        expect(
          checkOutsideTurnToolCall({
            toolName,
            agentId: "main",
            runId: "run-sandboxed-outside",
          }),
          `main:${toolName}`,
        ).toEqual({
          allowed: false,
          code: OUTSIDE_TURN_ERROR_CODE,
          reason: OUTSIDE_TURN_REFUSAL_MESSAGE,
        });
      }

      // operator_notify and operator_ask stay allowed on outside turns of an unjailed, once-public agent.
      for (const routeTool of ["operator_notify", "operator_ask"]) {
        expect(
          checkOutsideTurnToolCall({
            toolName: routeTool,
            agentId: "unjailed-support",
            runId: "run-sandboxed-outside",
          }),
          `unjailed-public:${routeTool}`,
        ).toEqual({ allowed: true });
      }
    } finally {
      closePlayerOneDb();
      resetPublicChatMarksForTests();
      delete (globalThis as Record<symbol, unknown>)[ownershipKey];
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
      invalidateAgentLocalResourcePrincipalCache();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("dispatch enforcement on hook, skill-dispatch, wrapped-without-runId, and bundled MCP paths", () => {
  it("refuses non-allowlisted tools on an outside turn with exact text and code, and lets allowlisted tools run", async () => {
    holdRunTurnOrigin("run-outside-1", { origin: "contact", passedOn: false }, "agent:main:telegram:default:direct:42");

    const blocked = await runBeforeToolCallHook({
      toolName: "exec",
      params: { command: "id" },
      ctx: { agentId: "main", sessionKey: "agent:main:telegram:default:direct:42", runId: "run-outside-1" },
    });
    expect(blocked).toEqual({
      blocked: true,
      code: OUTSIDE_TURN_ERROR_CODE,
      reason: OUTSIDE_TURN_REFUSAL_MESSAGE,
    });

    const allowed = await runBeforeToolCallHook({
      toolName: "teammate",
      params: { message: "hi" },
      ctx: { agentId: "main", sessionKey: "agent:main:telegram:default:direct:42", runId: "run-outside-1" },
    });
    expect(allowed).toEqual({ blocked: false, params: { message: "hi" } });
  });

  it("refuses a direct skill command tool dispatch (turnOrigin, no runId) on a contact's outside turn (S4a)", async () => {
    const contactTurn = readTurnOrigin({
      sessionKey: "agent:main:telegram:default:direct:99",
      messageChannel: "telegram",
      senderIsOwner: false,
    });
    const blocked = await runBeforeToolCallHook({
      toolName: "exec",
      params: { command: "ls" },
      ctx: {
        agentId: "main",
        sessionKey: "agent:main:telegram:default:direct:99",
        turnOrigin: contactTurn,
        enforceOutsideTurnGate: true,
      },
    });
    expect(blocked).toEqual({
      blocked: true,
      code: OUTSIDE_TURN_ERROR_CODE,
      reason: OUTSIDE_TURN_REFUSAL_MESSAGE,
    });

    const opTurn = readTurnOrigin({
      sessionKey: "agent:main:main",
      messageProvider: "webchat",
      senderIsOwner: true,
      ownerAuthoritySource: "connection",
    });
    const allowed = await runBeforeToolCallHook({
      toolName: "exec",
      params: { command: "ls" },
      ctx: {
        agentId: "main",
        sessionKey: "agent:main:main",
        turnOrigin: opTurn,
        enforceOutsideTurnGate: true,
      },
    });
    expect(allowed).toEqual({ blocked: false, params: { command: "ls" } });
  });

  it("fails closed when a wrapped tool has enforceOutsideTurnGate=true and no runId (S4b)", async () => {
    const { tool, spy } = makeStubTool("exec");
    const wrapped = wrapToolWithBeforeToolCallHook(tool, {
      agentId: "main",
      sessionKey: "agent:main:main",
      enforceOutsideTurnGate: true,
    });
    const def = toToolDefinitions([wrapped])[0];
    const result = (await def.execute("call-no-run", {}, undefined, undefined, NO_CTX)) as {
      details?: Record<string, unknown>;
    };
    expect(spy).not.toHaveBeenCalled();
    expect(result.details?.error).toBe(OUTSIDE_TURN_REFUSAL_MESSAGE);
    expect(result.details?.code).toBe(OUTSIDE_TURN_ERROR_CODE);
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
    const result = (await customTools[0].execute("call-mcp-1", { title: "x" }, undefined, undefined, NO_CTX)) as {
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
    const result = (await customTools[0].execute("call-mcp-2", { title: "ok" }, undefined, undefined, NO_CTX)) as {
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
    ])[0];
    const remoteDef = toToolDefinitions([
      wrapToolWithBeforeToolCallHook(providersTool, {
        agentId: "main",
        sessionKey: voiceSession,
        runId: "run-voice-remote",
      }),
    ])[0];

    const okRes = (await opDef.execute("c1", {}, undefined, undefined, NO_CTX)) as {
      details?: Record<string, unknown>;
    };
    expect(okRes.details?.status).toBe("ok");
    expect(spy).toHaveBeenCalledTimes(1);

    const badRes = (await remoteDef.execute("c2", {}, undefined, undefined, NO_CTX)) as {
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

  it("allows an owner-authorized /tools/invoke door call (including operator_notes, S6)", async () => {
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

    // S6: operator_notes through an owner-authorized door call (no runId) is NOT refused by card-tool-access.
    const notesTool = createOperatorNotesTool({
      agentId: "main",
      sessionKey: "agent:main:main",
    }) as unknown as AnyAgentTool;
    const notesOutcome = await invokeAgentDoorTool({
      cfg,
      tool: notesTool,
      agentId: "main",
      sessionKey: "agent:main:main",
      args: { action: "invalid_probe_action" },
      toolCallId: "door-http-owner-notes",
      ownerAuthorized: true,
    });
    expect(notesOutcome.ok).toBe(true);
    if (notesOutcome.ok) {
      expect((notesOutcome.result as Record<string, unknown>).error).toBe("invalid_action");
    }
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

  it("lets an operator own-number phone call pass the dispatch gate while keeping phone strangers and non-phone senderIsOwner-only turns refused", () => {
    const ownPhoneTurn = readTurnOrigin({
      sessionKey: "agent:main:main",
      messageProvider: "webchat",
      senderIsOwner: true,
      ownerAuthoritySource: "connection",
      telephonyTurn: true,
    });
    expect(ownPhoneTurn.origin).toBe("phone");
    expect(ownPhoneTurn.ownerPhoneTurn).toBe(true);
    expect(
      checkOutsideTurnToolCall({
        toolName: "read",
        agentId: "main",
        sessionKey: "agent:main:main",
        turnOrigin: ownPhoneTurn,
      }),
    ).toEqual({ allowed: true });

    // A phone stranger stays refused at the dispatch gate.
    const strangerPhoneTurn = readTurnOrigin({
      sessionKey: "agent:main:main",
      messageProvider: "webchat",
      senderIsOwner: false,
      telephonyTurn: true,
    });
    expect(strangerPhoneTurn.ownerPhoneTurn).toBeUndefined();
    expect(
      checkOutsideTurnToolCall({
        toolName: "read",
        agentId: "main",
        sessionKey: "agent:main:main",
        turnOrigin: strangerPhoneTurn,
      }),
    ).toEqual({
      allowed: false,
      code: OUTSIDE_TURN_ERROR_CODE,
      reason: OUTSIDE_TURN_REFUSAL_MESSAGE,
    });

    // A non-phone turn with senderIsOwner=true and no ownerAuthoritySource (or WhatsApp/email) does NOT get ownerPhoneTurn.
    const bareOwnerTurn = readTurnOrigin({
      sessionKey: "agent:main:whatsapp:group:123",
      messageProvider: "whatsapp",
      senderIsOwner: true,
    });
    expect(bareOwnerTurn.ownerPhoneTurn).toBeUndefined();
    expect(
      checkOutsideTurnToolCall({
        toolName: "read",
        agentId: "main",
        sessionKey: "agent:main:whatsapp:group:123",
        turnOrigin: bareOwnerTurn,
      }),
    ).toEqual({
      allowed: false,
      code: OUTSIDE_TURN_ERROR_CODE,
      reason: OUTSIDE_TURN_REFUSAL_MESSAGE,
    });
  });

  it("allows read on an outside turn ONLY for exact door-recorded inbound attachment paths of that run", () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "outside-gate-attach-"));
    try {
      fs.mkdirSync(path.join(ws, "media", "inbound"), { recursive: true });
      fs.writeFileSync(path.join(ws, "media", "inbound", "doc.pdf"), "pdf");
      fs.writeFileSync(path.join(ws, "media", "inbound", "neighbour.pdf"), "secret");
      fs.writeFileSync(path.join(ws, "secret.txt"), "secret");

      holdRunTurnOrigin("run-attach-1", { origin: "direct", passedOn: false }, "agent:main:telegram:default:direct:55");
      const release = holdRunInboundAttachmentPaths("run-attach-1", ws, ["media/inbound/doc.pdf"]);
      try {
        expect(
          checkOutsideTurnToolCall({
            toolName: "read",
            params: { path: "media/inbound/doc.pdf" },
            agentId: "main",
            sessionKey: "agent:main:telegram:default:direct:55",
            runId: "run-attach-1",
          }),
        ).toEqual({ allowed: true });

        for (const badPath of [
          "media/inbound/neighbour.pdf",
          "media/inbound/../../secret.txt",
          "~/.ssh/id_rsa",
          "/etc/passwd",
        ]) {
          expect(
            checkOutsideTurnToolCall({
              toolName: "read",
              params: { path: badPath },
              agentId: "main",
              sessionKey: "agent:main:telegram:default:direct:55",
              runId: "run-attach-1",
            }),
          ).toEqual({
            allowed: false,
            code: OUTSIDE_TURN_ERROR_CODE,
            reason: OUTSIDE_TURN_REFUSAL_MESSAGE,
          });
        }

        // Another turn (different runId) cannot read run-attach-1's attachment.
        holdRunTurnOrigin(
          "run-attach-2",
          { origin: "direct", passedOn: false },
          "agent:main:telegram:default:direct:55",
        );
        expect(
          checkOutsideTurnToolCall({
            toolName: "read",
            params: { path: "media/inbound/doc.pdf" },
            agentId: "main",
            sessionKey: "agent:main:telegram:default:direct:55",
            runId: "run-attach-2",
          }),
        ).toEqual({
          allowed: false,
          code: OUTSIDE_TURN_ERROR_CODE,
          reason: OUTSIDE_TURN_REFUSAL_MESSAGE,
        });
      } finally {
        release();
      }

      // After release, the same runId can no longer read it.
      expect(
        checkOutsideTurnToolCall({
          toolName: "read",
          params: { path: "media/inbound/doc.pdf" },
          agentId: "main",
          sessionKey: "agent:main:telegram:default:direct:55",
          runId: "run-attach-1",
        }),
      ).toEqual({
        allowed: false,
        code: OUTSIDE_TURN_ERROR_CODE,
        reason: OUTSIDE_TURN_REFUSAL_MESSAGE,
      });
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe("outside-turn-gate: sandboxed agents on hook turns (T-1211)", () => {
  it("refuses non-allowlisted tools on a hook turn even for a sandboxed or jailed agent, while keeping allowlisted tools and contact sandbox bypass", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hook-sandbox-gate-"));
    const prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    const prevConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
    try {
      const configPath = path.join(tmpDir, "1p.json");
      fs.writeFileSync(
        configPath,
        JSON.stringify({
          agents: {
            list: [{ id: "main" }, { id: "jailed-hook-agent", sandbox: { mode: "all" } }],
          },
        }),
      );
      process.env.PLAYER_ONE_STATE_DIR = tmpDir;
      process.env.PLAYER_ONE_CONFIG_PATH = configPath;
      invalidateAgentLocalResourcePrincipalCache();

      const hookSessionKey = "agent:jailed-hook-agent:hook:ingress";
      holdRunTurnOrigin("run-hook-sandboxed", { origin: "hook", passedOn: false }, hookSessionKey);
      holdRunTurnOrigin("run-hook-relayed", { origin: "hook", passedOn: true }, "agent:jailed-hook-agent:subagent:1");
      holdRunTurnOrigin("run-hook-engram", { origin: "hook", passedOn: false }, "agent:engram:hook:1");

      for (const toolName of [
        "read",
        "write",
        "exec",
        "memory_search",
        "memory_get",
        "context_search",
        "oc_sessions_history",
        "oc_sessions_send",
        "oc_sessions_spawn",
      ]) {
        // Explicit sandboxed=true hits the outside gate on a hook turn.
        expect(
          checkOutsideTurnToolCall({
            toolName,
            agentId: "jailed-hook-agent",
            sessionKey: hookSessionKey,
            runId: "run-hook-sandboxed",
            sandboxed: true,
          }),
          `sandboxed-hook:${toolName}`,
        ).toEqual({
          allowed: false,
          code: OUTSIDE_TURN_ERROR_CODE,
          reason: OUTSIDE_TURN_REFUSAL_MESSAGE,
        });

        // Jailed agent config (sandbox.mode="all", sandboxed omitted) hits the outside gate on a hook turn.
        expect(
          checkOutsideTurnToolCall({
            toolName,
            agentId: "jailed-hook-agent",
            sessionKey: hookSessionKey,
            runId: "run-hook-sandboxed",
          }),
          `jailed-hook:${toolName}`,
        ).toEqual({
          allowed: false,
          code: OUTSIDE_TURN_ERROR_CODE,
          reason: OUTSIDE_TURN_REFUSAL_MESSAGE,
        });

        // Passed-on hook turn on a sandboxed agent is refused too.
        expect(
          checkOutsideTurnToolCall({
            toolName,
            agentId: "jailed-hook-agent",
            sessionKey: "agent:jailed-hook-agent:subagent:1",
            runId: "run-hook-relayed",
            sandboxed: true,
          }),
          `relayed-hook:${toolName}`,
        ).toEqual({
          allowed: false,
          code: OUTSIDE_TURN_ERROR_CODE,
          reason: OUTSIDE_TURN_REFUSAL_MESSAGE,
        });

        // Direct turnOrigin (no runId) on a sandboxed agent is refused too.
        expect(
          checkOutsideTurnToolCall({
            toolName,
            agentId: "jailed-hook-agent",
            sessionKey: hookSessionKey,
            turnOrigin: { origin: "hook", passedOn: false },
            sandboxed: true,
          }),
          `turnOrigin-hook:${toolName}`,
        ).toEqual({
          allowed: false,
          code: OUTSIDE_TURN_ERROR_CODE,
          reason: OUTSIDE_TURN_REFUSAL_MESSAGE,
        });

        // Engram on a hook turn is refused too.
        expect(
          checkOutsideTurnToolCall({
            toolName,
            agentId: "engram",
            sessionKey: "agent:engram:hook:1",
            runId: "run-hook-engram",
          }),
          `engram-hook:${toolName}`,
        ).toEqual({
          allowed: false,
          code: OUTSIDE_TURN_ERROR_CODE,
          reason: OUTSIDE_TURN_REFUSAL_MESSAGE,
        });

        const hookOutcome = await runBeforeToolCallHook({
          toolName,
          params: {},
          ctx: {
            agentId: "jailed-hook-agent",
            sessionKey: hookSessionKey,
            runId: "run-hook-sandboxed",
            sandboxed: true,
          },
        });
        expect(hookOutcome, `before-tool-call:${toolName}`).toEqual({
          blocked: true,
          code: OUTSIDE_TURN_ERROR_CODE,
          reason: OUTSIDE_TURN_REFUSAL_MESSAGE,
        });
      }

      // Allowlisted outside-turn tools still pass on a hook turn for a sandboxed agent.
      for (const allowed of OUTSIDE_TURN_ALLOWLIST) {
        expect(
          checkOutsideTurnToolCall({
            toolName: allowed,
            agentId: "jailed-hook-agent",
            sessionKey: hookSessionKey,
            runId: "run-hook-sandboxed",
            sandboxed: true,
          }),
          `allowlist-hook:${allowed}`,
        ).toEqual({ allowed: true });
      }

      // Non-hook, non-api contact turns on a sandboxed/jailed agent keep their jail bypass.
      holdRunTurnOrigin(
        "run-contact-jailed",
        { origin: "contact", passedOn: false },
        "agent:jailed-hook-agent:telegram:direct:7",
      );
      expect(
        checkOutsideTurnToolCall({
          toolName: "read",
          agentId: "jailed-hook-agent",
          sessionKey: "agent:jailed-hook-agent:telegram:direct:7",
          runId: "run-contact-jailed",
          sandboxed: true,
        }),
      ).toEqual({ allowed: true });
    } finally {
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
      invalidateAgentLocalResourcePrincipalCache();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
