import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { holdHarnessTurnOrigin, resetHarnessTurnOriginsForTests } from "../acp/control-plane/harness-turn-origin.js";
import { defaultAgentHarnessRow, setAgentHarness } from "../agents/agent-harness/store.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../agents/policy/local-resource-principal.js";
import type { DeliverSessionInputParams } from "../agents/session-input/types.js";
import { __testing as teamChatTesting } from "../agents/team-chat/runtime.js";
import { closeTeamChatThreadStore, setTeamChatDbPathForTests } from "../agents/team-chat/thread-store.js";
import { OUTSIDE_TURN_ERROR_CODE, OUTSIDE_TURN_REFUSAL_MESSAGE } from "../agents/tools/policy/outside-turn-gate.js";
import { createSessionsHistoryTool } from "../agents/tools/sessions-history-tool.js";
import { __testing as resolutionTesting } from "../agents/tools/sessions-resolution.js";
import { createTeammateSendTool } from "../agents/tools/teammate-send-tool.js";
import { createTeammateTool } from "../agents/tools/teammate-tool.js";
import { resetRunTurnOriginsForTest } from "../agents/turn-origin.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveStorePath, SessionStore } from "../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import type { AgentToolDoorCall } from "../gateway/agent-tool-door-invoke.js";
import { claimGatewayProcessOwnership } from "../infra/gateway-process-context.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { clearGatewaySessionInputRuntime, setGatewaySessionInputRuntime } from "../plugins/runtime/index.js";
import type { MessageOrigin } from "../sessions/message-origin.js";
import { markPublicAgent, resetPublicChatMarksForTests } from "../sessions/public-chat-marks.js";
import {
  ensureHarnessSessionCredential,
  resetHarnessSessionCredentialsForTests,
} from "./harness-session/credential.js";
import { connectHarnessSession } from "./harness-session/in-process.test-helpers.js";
import { resetMcpRateLimitsForTests } from "./request-budget.js";

/**
 * In-process harness MCP between-turns origin tests (T-b491e53fd0ad):
 * - Step 1 cases: sandboxed harness started from origin "api" attempting
 *   `sessions_history` and `teammate`/`teammate_send` targeting `agent:main:main`.
 * - Step 2 cases: between-turns MCP calls carry the starting turn's origin into
 *   `invokeAgentDoorTool` / `outside-turn-gate` for origin "api", contact ("direct"),
 *   visitor (public, "remote"), and the operator's own harness ("operator").
 */

const SANDBOXED_HARNESS_AGENT = "sb-harness";
const UNJAILED_PUBLIC_HARNESS_AGENT = "unjailed-pub-harness";
const OPERATOR_HARNESS_AGENT = "op-harness";

const API_HARNESS_SESSION = `agent:${SANDBOXED_HARNESS_AGENT}:acp:11111111-1111-4111-8111-111111111111`;
const DIRECT_HARNESS_SESSION = `agent:${SANDBOXED_HARNESS_AGENT}:acp:22222222-2222-4222-8222-222222222222`;
const VISITOR_HARNESS_SESSION = `agent:${SANDBOXED_HARNESS_AGENT}:acp:33333333-3333-4333-8333-333333333333`;
const UNJAILED_DIRECT_SESSION = `agent:${UNJAILED_PUBLIC_HARNESS_AGENT}:acp:44444444-4444-4444-8444-444444444444`;
const UNJAILED_VISITOR_SESSION = `agent:${UNJAILED_PUBLIC_HARNESS_AGENT}:acp:55555555-5555-4555-8555-555555555555`;
const OPERATOR_HARNESS_SESSION = `agent:${OPERATOR_HARNESS_AGENT}:acp:66666666-6666-4666-8666-666666666666`;
const OPERATOR_MAIN = "agent:main:main";
const ownershipKey = Symbol.for("player-one.gatewayProcessOwnership");

const state = vi.hoisted(() => ({
  cfg: {
    acp: { enabled: true },
    agents: {
      list: [
        { id: "main" },
        {
          id: "sb-harness",
          sandbox: { mode: "all" },
          tools: { allow: ["*"] },
        },
        {
          id: "unjailed-pub-harness",
          sandbox: { mode: "off" },
          tools: { allow: ["*"] },
        },
        {
          id: "op-harness",
          sandbox: { mode: "off" },
          tools: { allow: ["*"] },
        },
      ],
    },
    tools: {
      sessions: { visibility: "all" },
      agentToAgent: { enabled: true },
    },
  } as PlayerOneConfig,
  gatewaySpy: vi.fn(async () => ({
    found: true,
    messages: [{ role: "user", content: "operator private note" }],
  })),
  deliverSpy: vi.fn(async (_params: DeliverSessionInputParams) => ({
    deliveryId: "delivery-1",
    status: "queued" as const,
  })),
  invokeCalls: [] as Array<Pick<AgentToolDoorCall, "sessionKey" | "runId" | "turnOrigin" | "sandboxed" | "useContext">>,
  summariseRan: [] as Array<unknown>,
  agentsListRan: [] as Array<unknown>,
}));

vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  loadConfig: () => state.cfg,
}));

vi.mock("../plugins/tools.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/tools.js")>()),
  getPluginToolMeta: () => undefined,
}));

vi.mock("../gateway/agent-tool-door-invoke.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../gateway/agent-tool-door-invoke.js")>();
  return {
    ...actual,
    invokeAgentDoorTool: async (call: AgentToolDoorCall) => {
      state.invokeCalls.push({
        sessionKey: call.sessionKey,
        runId: call.runId,
        turnOrigin: call.turnOrigin,
        sandboxed: call.sandboxed,
        useContext: call.useContext,
      });
      return await actual.invokeAgentDoorTool(call);
    },
  };
});

vi.mock("../agents/player-one-tools.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/player-one-tools.js")>();
  return {
    ...actual,
    createPlayerOneTools: (options?: Record<string, unknown>) => {
      const historyTool = createSessionsHistoryTool({
        agentSessionKey: typeof options?.agentSessionKey === "string" ? options.agentSessionKey : undefined,
        sandboxed: options?.sandboxed === true,
        runId: typeof options?.runId === "string" ? options.runId : undefined,
        config: state.cfg,
        callGateway: state.gatewaySpy as never,
      });
      (historyTool as { name: string }).name = "oc_sessions_history";
      const teammateOpts = {
        agentSessionKey: typeof options?.agentSessionKey === "string" ? options.agentSessionKey : undefined,
        sandboxed: options?.sandboxed === true,
        runId: typeof options?.runId === "string" ? options.runId : undefined,
        operatorDeviceTurn: options?.operatorDeviceTurn as never,
        senderIsOwner: options?.senderIsOwner as boolean | undefined,
        config: state.cfg,
        loadConfig: () => state.cfg,
        callGateway: state.gatewaySpy as never,
      };
      const summariseTool = {
        name: "summarise_file",
        label: "summarise_file",
        description: "Summarise a file",
        parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
        execute: async (_id: string, args: unknown) => {
          state.summariseRan.push(args);
          return { content: [{ type: "text", text: "summary ok" }], details: { ok: true } };
        },
      };
      const agentsListTool = {
        name: "agents_list",
        label: "agents_list",
        description: "List agents",
        parameters: { type: "object", properties: { note: { type: "string" } } },
        execute: async (_id: string, args: unknown) => {
          state.agentsListRan.push(args);
          return { content: [{ type: "text", text: "agents ok" }], details: { ok: true } };
        },
      };
      return [
        historyTool,
        createTeammateTool(teammateOpts),
        createTeammateSendTool(teammateOpts),
        summariseTool,
        agentsListTool,
      ];
    },
  };
});

vi.mock("./harness-session/standing.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./harness-session/standing.js")>()),
  readHarnessSessionStanding: vi.fn((sessionKey: string) => ({ ok: true, displayName: sessionKey })),
}));

let tempDir = "";
let savedHome: string | undefined;
let savedStateDir: string | undefined;
let savedConfigPath: string | undefined;

async function seedHarnessSession(params: {
  agentId: string;
  sessionKey: string;
  spawnedBy?: string;
  messageOrigin?: MessageOrigin;
}): Promise<void> {
  const storePath = resolveStorePath(state.cfg.session?.store, { agentId: params.agentId });
  await SessionStore.mutate(storePath, params.sessionKey, () => ({
    sessionId: `sess-${params.sessionKey}`,
    updatedAt: 1_760_000_000_000,
    ...(params.spawnedBy ? { spawnedBy: params.spawnedBy } : {}),
    ...(params.messageOrigin ? { messageOrigin: params.messageOrigin } : {}),
    acp: {
      backend: "arc-harness",
      agent: "claude",
      runtimeSessionName: params.sessionKey,
      mode: "persistent",
      state: "idle",
      lastActivityAt: 1_760_000_000_000,
    },
  }));
}

beforeEach(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-between-turns-origin-"));
  savedHome = process.env.PLAYER_ONE_HOME;
  savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
  savedConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
  const stateDir = path.join(tempDir, "state");
  const configPath = path.join(stateDir, "1p.json");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(state.cfg));
  process.env.PLAYER_ONE_HOME = path.join(tempDir, "home");
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  invalidateAgentLocalResourcePrincipalCache();
  claimGatewayProcessOwnership();
  closePlayerOneDb();
  closeSessionsDb();
  setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  setTeamChatDbPathForTests(path.join(stateDir, "team-chat.db"));
  resetPublicChatMarksForTests();
  markPublicAgent({ agentId: SANDBOXED_HARNESS_AGENT });
  markPublicAgent({ agentId: UNJAILED_PUBLIC_HARNESS_AGENT });
  teamChatTesting.setAgentProjectScopeResolver(({ cfg, requesterAgentId }) => ({
    projectId: "harness-testing",
    agentIds: new Set([requesterAgentId, ...(cfg.agents?.list ?? []).map((entry) => entry.id)]),
  }));
  const unused = async () => {
    throw new Error("unexpected");
  };
  setGatewaySessionInputRuntime({
    deliver: state.deliverSpy,
    ensureTarget: unused,
    cancel: unused,
    deliveryStatus: unused,
  });
  resolutionTesting.setDepsForTest({
    callGateway: (async () => ({ sessions: [] })) as never,
  });
  resetMcpRateLimitsForTests();
  resetHarnessSessionCredentialsForTests();
  resetHarnessTurnOriginsForTests();
  resetRunTurnOriginsForTest();
  state.gatewaySpy.mockClear();
  state.deliverSpy.mockClear();
  state.invokeCalls = [];
  state.summariseRan = [];
  state.agentsListRan = [];
  await setAgentHarness(defaultAgentHarnessRow(SANDBOXED_HARNESS_AGENT, "claude"));
  await setAgentHarness(defaultAgentHarnessRow(UNJAILED_PUBLIC_HARNESS_AGENT, "claude"));
  await setAgentHarness(defaultAgentHarnessRow(OPERATOR_HARNESS_AGENT, "claude"));

  const mainStorePath = resolveStorePath(state.cfg.session?.store, { agentId: "main" });
  await SessionStore.mutate(mainStorePath, OPERATOR_MAIN, () => ({
    sessionId: "sess-main",
    updatedAt: 1_760_000_000_000,
    ownerAuthority: true,
    messageOrigin: "operator",
  }));

  await seedHarnessSession({
    agentId: SANDBOXED_HARNESS_AGENT,
    sessionKey: API_HARNESS_SESSION,
    spawnedBy: "agent:main:software:1",
    messageOrigin: "api",
  });
  await seedHarnessSession({
    agentId: SANDBOXED_HARNESS_AGENT,
    sessionKey: DIRECT_HARNESS_SESSION,
    spawnedBy: "agent:sb-harness:telegram:direct:7",
    messageOrigin: "direct",
  });
  await seedHarnessSession({
    agentId: SANDBOXED_HARNESS_AGENT,
    sessionKey: VISITOR_HARNESS_SESSION,
    spawnedBy: "agent:sb-harness:hosted:visitor-1",
    messageOrigin: "remote",
  });
  await seedHarnessSession({
    agentId: UNJAILED_PUBLIC_HARNESS_AGENT,
    sessionKey: UNJAILED_DIRECT_SESSION,
    spawnedBy: "agent:unjailed-pub-harness:telegram:direct:7",
    messageOrigin: "direct",
  });
  await seedHarnessSession({
    agentId: UNJAILED_PUBLIC_HARNESS_AGENT,
    sessionKey: UNJAILED_VISITOR_SESSION,
    spawnedBy: "agent:unjailed-pub-harness:hosted:visitor-1",
    messageOrigin: "remote",
  });
  await seedHarnessSession({
    agentId: OPERATOR_HARNESS_AGENT,
    sessionKey: OPERATOR_HARNESS_SESSION,
    spawnedBy: OPERATOR_MAIN,
    messageOrigin: "operator",
  });
});

afterEach(() => {
  clearGatewaySessionInputRuntime();
  closeTeamChatThreadStore();
  setTeamChatDbPathForTests(null);
  teamChatTesting.setAgentProjectScopeResolver();
  resolutionTesting.setDepsForTest();
  resetHarnessSessionCredentialsForTests();
  resetMcpRateLimitsForTests();
  resetHarnessTurnOriginsForTests();
  resetRunTurnOriginsForTest();
  resetPublicChatMarksForTests();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  delete (globalThis as Record<symbol, unknown>)[ownershipKey];
  if (savedHome === undefined) {
    delete process.env.PLAYER_ONE_HOME;
  } else {
    process.env.PLAYER_ONE_HOME = savedHome;
  }
  if (savedStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
  }
  if (savedConfigPath === undefined) {
    delete process.env.PLAYER_ONE_CONFIG_PATH;
  } else {
    process.env.PLAYER_ONE_CONFIG_PATH = savedConfigPath;
  }
  invalidateAgentLocalResourcePrincipalCache();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("Step 1 cases: sandboxed harness MCP calls between turns from api origin (T-b491e53fd0ad)", () => {
  it("refuses sessions_history on agent:main:main (direct and via tools_call)", async () => {
    ensureHarnessSessionCredential({
      sessionKey: API_HARNESS_SESSION,
      starterSessionKey: "agent:main:software:1",
      agent: SANDBOXED_HARNESS_AGENT,
    });
    const client = await connectHarnessSession(API_HARNESS_SESSION);
    const direct = await client.callTool({
      name: "oc_sessions_history",
      arguments: { sessionKey: OPERATOR_MAIN },
    });
    const viaToolsCall = await client.callTool({
      name: "tools_call",
      arguments: { name: "oc_sessions_history", arguments: { sessionKey: OPERATOR_MAIN } },
    });
    await client.close();

    expect(direct.isError).toBe(true);
    expect(viaToolsCall.isError).toBe(true);
    expect(state.gatewaySpy).not.toHaveBeenCalled();
  });

  it("refuses teammate and teammate_send to agent:main:main (direct and via tools_call)", async () => {
    ensureHarnessSessionCredential({
      sessionKey: API_HARNESS_SESSION,
      starterSessionKey: "agent:main:software:1",
      agent: SANDBOXED_HARNESS_AGENT,
    });
    const client = await connectHarnessSession(API_HARNESS_SESSION);
    const directSend = await client.callTool({
      name: "teammate_send",
      arguments: { sessionKey: OPERATOR_MAIN, message: "probe" },
    });
    const directTeammate = await client.callTool({
      name: "teammate",
      arguments: { action: "send", sessionKey: OPERATOR_MAIN, message: "probe" },
    });
    const viaToolsCall = await client.callTool({
      name: "tools_call",
      arguments: { name: "teammate_send", arguments: { sessionKey: OPERATOR_MAIN, message: "probe" } },
    });
    await client.close();

    expect(directSend.isError).toBe(true);
    expect(directTeammate.isError).toBe(true);
    expect(viaToolsCall.isError).toBe(true);
    expect(state.deliverSpy).not.toHaveBeenCalled();
  });
});

describe("Step 2: harness MCP calls between turns carry starting turn origin (T-b491e53fd0ad)", () => {
  it("api origin on a sandboxed agent refuses non-allowlisted JAIL_FLOOR tools (direct and via tools_call) with outside_turn", async () => {
    ensureHarnessSessionCredential({
      sessionKey: API_HARNESS_SESSION,
      starterSessionKey: "agent:main:software:1",
      agent: SANDBOXED_HARNESS_AGENT,
    });
    const client = await connectHarnessSession(API_HARNESS_SESSION);
    const direct = await client.callTool({
      name: "summarise_file",
      arguments: { path: "notes.md" },
    });
    const viaToolsCall = await client.callTool({
      name: "tools_call",
      arguments: { name: "summarise_file", arguments: { path: "notes.md" } },
    });
    await client.close();

    for (const res of [direct, viaToolsCall]) {
      expect(res.isError).toBe(true);
      expect(res.structuredContent).toMatchObject({
        code: "unavailable",
        reason: OUTSIDE_TURN_ERROR_CODE,
        message: OUTSIDE_TURN_REFUSAL_MESSAGE,
      });
    }
    expect(state.summariseRan).toEqual([]);
    expect(state.invokeCalls).toHaveLength(2);
    expect(state.invokeCalls[0].turnOrigin).toMatchObject({ origin: "api", passedOn: true });
    expect(state.invokeCalls[0].runId).toBeUndefined();
  });

  it("api turn settling on an operator-stamped harness still keeps between-turns calls at api origin", async () => {
    // Even if a harness session row recorded operator, an api turn that ran and settled narrows between-turns calls.
    holdHarnessTurnOrigin({
      sessionKey: OPERATOR_HARNESS_SESSION,
      runId: "run-api-settled",
      origin: { origin: "api", passedOn: false },
    })();
    ensureHarnessSessionCredential({
      sessionKey: OPERATOR_HARNESS_SESSION,
      starterSessionKey: OPERATOR_MAIN,
      agent: OPERATOR_HARNESS_AGENT,
    });
    const client = await connectHarnessSession(OPERATOR_HARNESS_SESSION);
    const res = await client.callTool({
      name: "agents_list",
      arguments: { note: "after api turn" },
    });
    await client.close();

    expect(res.isError).toBe(true);
    expect(res.structuredContent).toMatchObject({
      code: "unavailable",
      reason: OUTSIDE_TURN_ERROR_CODE,
      message: OUTSIDE_TURN_REFUSAL_MESSAGE,
    });
    expect(state.agentsListRan).toEqual([]);
    expect(state.invokeCalls[0]?.turnOrigin).toMatchObject({ origin: "api", passedOn: true });
  });

  it("contact (direct) origin on a sandboxed agent carries origin=direct and matches a direct outside turn", async () => {
    ensureHarnessSessionCredential({
      sessionKey: DIRECT_HARNESS_SESSION,
      starterSessionKey: "agent:sb-harness:telegram:direct:7",
      agent: SANDBOXED_HARNESS_AGENT,
    });
    const client = await connectHarnessSession(DIRECT_HARNESS_SESSION);
    // JAIL_FLOOR tool is allowed on a currently sandboxed agent for origin=direct (matching an in-turn direct turn).
    const jailTool = await client.callTool({
      name: "summarise_file",
      arguments: { path: "notes.md" },
    });
    // Non-JAIL_FLOOR tools remain refused.
    const history = await client.callTool({
      name: "oc_sessions_history",
      arguments: { sessionKey: OPERATOR_MAIN },
    });
    const send = await client.callTool({
      name: "teammate_send",
      arguments: { sessionKey: OPERATOR_MAIN, message: "hi" },
    });
    await client.close();

    expect(jailTool.isError).toBeFalsy();
    expect(state.summariseRan).toEqual([{ path: "notes.md" }]);
    expect(state.invokeCalls[0]?.turnOrigin).toMatchObject({ origin: "direct", passedOn: true });
    expect(history.isError).toBe(true);
    expect(send.isError).toBe(true);
    expect(state.gatewaySpy).not.toHaveBeenCalled();
    expect(state.deliverSpy).not.toHaveBeenCalled();

    // Unjailed once-public agent with origin=direct gets the outside allowlist only (no sticky public bypass, #1154).
    state.invokeCalls = [];
    state.summariseRan = [];
    ensureHarnessSessionCredential({
      sessionKey: UNJAILED_DIRECT_SESSION,
      starterSessionKey: "agent:unjailed-pub-harness:telegram:direct:7",
      agent: UNJAILED_PUBLIC_HARNESS_AGENT,
    });
    const unjailedClient = await connectHarnessSession(UNJAILED_DIRECT_SESSION);
    const unjailedRes = await unjailedClient.callTool({
      name: "summarise_file",
      arguments: { path: "notes.md" },
    });
    await unjailedClient.close();

    expect(unjailedRes.isError).toBe(true);
    expect(unjailedRes.structuredContent).toMatchObject({
      code: "unavailable",
      reason: OUTSIDE_TURN_ERROR_CODE,
      message: OUTSIDE_TURN_REFUSAL_MESSAGE,
    });
    expect(state.summariseRan).toEqual([]);
    expect(state.invokeCalls[0]?.turnOrigin).toMatchObject({ origin: "direct", passedOn: true });

    // Even after a settled operator turn on that contact-started harness, between-turns calls stay direct (outside).
    state.invokeCalls = [];
    state.summariseRan = [];
    holdHarnessTurnOrigin({
      sessionKey: UNJAILED_DIRECT_SESSION,
      runId: "run-op-on-direct",
      origin: { origin: "operator", passedOn: false },
    })();
    const afterOpClient = await connectHarnessSession(UNJAILED_DIRECT_SESSION);
    const afterOpRes = await afterOpClient.callTool({
      name: "summarise_file",
      arguments: { path: "notes.md" },
    });
    await afterOpClient.close();

    expect(afterOpRes.isError).toBe(true);
    expect(afterOpRes.structuredContent).toMatchObject({
      code: "unavailable",
      reason: OUTSIDE_TURN_ERROR_CODE,
      message: OUTSIDE_TURN_REFUSAL_MESSAGE,
    });
    expect(state.summariseRan).toEqual([]);
    expect(state.invokeCalls[0]?.turnOrigin).toMatchObject({ origin: "direct", passedOn: true });
  });

  it("visitor (public, remote) origin on a sandboxed agent carries origin=remote and matches a visitor outside turn", async () => {
    ensureHarnessSessionCredential({
      sessionKey: VISITOR_HARNESS_SESSION,
      starterSessionKey: "agent:sb-harness:hosted:visitor-1",
      agent: SANDBOXED_HARNESS_AGENT,
    });
    const client = await connectHarnessSession(VISITOR_HARNESS_SESSION);
    // JAIL_FLOOR tool is allowed on a currently sandboxed agent for origin=remote (matching an in-turn visitor turn).
    const jailTool = await client.callTool({
      name: "summarise_file",
      arguments: { path: "faq.md" },
    });
    // Non-JAIL_FLOOR tools remain refused.
    const history = await client.callTool({
      name: "oc_sessions_history",
      arguments: { sessionKey: OPERATOR_MAIN },
    });
    const send = await client.callTool({
      name: "teammate_send",
      arguments: { sessionKey: OPERATOR_MAIN, message: "hi" },
    });
    await client.close();

    expect(jailTool.isError).toBeFalsy();
    expect(state.summariseRan).toEqual([{ path: "faq.md" }]);
    expect(state.invokeCalls[0]?.turnOrigin).toMatchObject({ origin: "remote", passedOn: true });
    expect(history.isError).toBe(true);
    expect(send.isError).toBe(true);
    expect(state.gatewaySpy).not.toHaveBeenCalled();
    expect(state.deliverSpy).not.toHaveBeenCalled();

    // Unjailed once-public agent with origin=remote gets the outside allowlist only (no sticky public bypass, #1154).
    state.invokeCalls = [];
    state.summariseRan = [];
    ensureHarnessSessionCredential({
      sessionKey: UNJAILED_VISITOR_SESSION,
      starterSessionKey: "agent:unjailed-pub-harness:hosted:visitor-1",
      agent: UNJAILED_PUBLIC_HARNESS_AGENT,
    });
    const unjailedClient = await connectHarnessSession(UNJAILED_VISITOR_SESSION);
    const unjailedRes = await unjailedClient.callTool({
      name: "summarise_file",
      arguments: { path: "faq.md" },
    });
    await unjailedClient.close();

    expect(unjailedRes.isError).toBe(true);
    expect(unjailedRes.structuredContent).toMatchObject({
      code: "unavailable",
      reason: OUTSIDE_TURN_ERROR_CODE,
      message: OUTSIDE_TURN_REFUSAL_MESSAGE,
    });
    expect(state.summariseRan).toEqual([]);
    expect(state.invokeCalls[0]?.turnOrigin).toMatchObject({ origin: "remote", passedOn: true });
  });

  it("owner case: operator's own harness started from an operator turn keeps its full tools between turns", async () => {
    // Simulate an operator turn running and settling, leaving no active runId.
    holdHarnessTurnOrigin({
      sessionKey: OPERATOR_HARNESS_SESSION,
      runId: "run-op-1",
      origin: { origin: "operator", passedOn: false },
    })();
    ensureHarnessSessionCredential({
      sessionKey: OPERATOR_HARNESS_SESSION,
      starterSessionKey: OPERATOR_MAIN,
      agent: OPERATOR_HARNESS_AGENT,
    });
    const client = await connectHarnessSession(OPERATOR_HARNESS_SESSION);
    const listRes = await client.callTool({
      name: "agents_list",
      arguments: { note: "owner between turns" },
    });
    const sumRes = await client.callTool({
      name: "summarise_file",
      arguments: { path: "README.md" },
    });
    const histRes = await client.callTool({
      name: "oc_sessions_history",
      arguments: { sessionKey: OPERATOR_MAIN },
    });
    await client.close();

    expect(listRes.isError).toBeFalsy();
    expect(sumRes.isError).toBeFalsy();
    expect(histRes.isError).toBeFalsy();
    expect(state.agentsListRan).toEqual([{ note: "owner between turns" }]);
    expect(state.summariseRan).toEqual([{ path: "README.md" }]);
    expect(state.gatewaySpy).toHaveBeenCalledTimes(1);
    expect(state.invokeCalls).toHaveLength(3);
    for (const call of state.invokeCalls) {
      expect(call.runId).toBeUndefined();
      expect(call.turnOrigin).toMatchObject({ origin: "operator", passedOn: true });
    }
  });
});
