import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultAgentHarnessRow, setAgentHarness } from "../agents/agent-harness/store.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../agents/policy/local-resource-principal.js";
import type { DeliverSessionInputParams } from "../agents/session-input/types.js";
import { __testing as teamChatTesting } from "../agents/team-chat/runtime.js";
import { closeTeamChatThreadStore, setTeamChatDbPathForTests } from "../agents/team-chat/thread-store.js";
import { createSessionsHistoryTool } from "../agents/tools/sessions-history-tool.js";
import { __testing as resolutionTesting } from "../agents/tools/sessions-resolution.js";
import { createTeammateSendTool } from "../agents/tools/teammate-send-tool.js";
import { createTeammateTool } from "../agents/tools/teammate-tool.js";
import { resetRunTurnOriginsForTest } from "../agents/turn-origin.js";
import { resetHarnessTurnOriginsForTests } from "../acp/control-plane/harness-turn-origin.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveStorePath, SessionStore } from "../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { claimGatewayProcessOwnership } from "../infra/gateway-process-context.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { clearGatewaySessionInputRuntime, setGatewaySessionInputRuntime } from "../plugins/runtime/index.js";
import {
  ensureHarnessSessionCredential,
  resetHarnessSessionCredentialsForTests,
} from "./harness-session/credential.js";
import { connectHarnessSession } from "./harness-session/in-process.test-helpers.js";
import { resetMcpRateLimitsForTests } from "./request-budget.js";

/**
 * Step 1 proof test (T-b491e53fd0ad): at base aa356b8617 (before any fix),
 * verify what happens when a sandboxed harness agent makes a between-turns MCP
 * call in a session started from an outside turn (origin "api"):
 * 1. `sessions_history` (`oc_sessions_history`) on `agent:main:main`;
 * 2. `teammate` / `teammate_send` to `agent:main:main`;
 * 3. a `JAIL_FLOOR` tool (`summarise_file`) reachable through `openAgentToolDoor`,
 *    to check whether the `outside-turn-gate` sandbox bypass fires without `turnOrigin`.
 */

const SANDBOXED_HARNESS_AGENT = "sb-harness";
const API_HARNESS_SESSION = `agent:${SANDBOXED_HARNESS_AGENT}:acp:11111111-1111-4111-8111-111111111111`;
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
  summariseRan: [] as Array<unknown>,
}));

vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  loadConfig: () => state.cfg,
}));

vi.mock("../plugins/tools.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/tools.js")>()),
  getPluginToolMeta: () => undefined,
}));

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
      return [historyTool, createTeammateTool(teammateOpts), createTeammateSendTool(teammateOpts), summariseTool];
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
  state.summariseRan = [];
  await setAgentHarness(defaultAgentHarnessRow(SANDBOXED_HARNESS_AGENT, "claude"));

  // Seed the operator main session and the api-started sandboxed harness session.
  const mainStorePath = resolveStorePath(state.cfg.session?.store, { agentId: "main" });
  await SessionStore.mutate(mainStorePath, OPERATOR_MAIN, () => ({
    sessionId: "sess-main",
    updatedAt: 1_760_000_000_000,
    ownerAuthority: true,
    messageOrigin: "operator",
  }));

  const harnessStorePath = resolveStorePath(state.cfg.session?.store, { agentId: SANDBOXED_HARNESS_AGENT });
  await SessionStore.mutate(harnessStorePath, API_HARNESS_SESSION, () => ({
    sessionId: "sess-api-harness",
    updatedAt: 1_760_000_000_000,
    spawnedBy: "agent:main:software:1",
    messageOrigin: "api",
    acp: {
      backend: "arc-harness",
      agent: "claude",
      runtimeSessionName: API_HARNESS_SESSION,
      mode: "persistent",
      state: "idle",
      lastActivityAt: 1_760_000_000_000,
    },
  }));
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

describe("Step 1 proof: sandboxed harness MCP calls between turns from api origin (T-b491e53fd0ad)", () => {
  it("1) refuses sessions_history on agent:main:main (direct and via tools_call)", async () => {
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

  it("2) refuses teammate and teammate_send to agent:main:main (direct and via tools_call)", async () => {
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

  it("3) proves the api outside-turn-gate bypass on a JAIL_FLOOR tool (summarise_file) between turns at base", async () => {
    ensureHarnessSessionCredential({
      sessionKey: API_HARNESS_SESSION,
      starterSessionKey: "agent:main:software:1",
      agent: SANDBOXED_HARNESS_AGENT,
    });
    const client = await connectHarnessSession(API_HARNESS_SESSION);
    const res = await client.callTool({
      name: "summarise_file",
      arguments: { path: "notes.md" },
    });
    await client.close();

    // At base aa356b8617 (before step 2 fix), this bypasses the api gate because
    // session-agent-tools passes no runId and no turnOrigin between turns.
    expect(res.isError).toBeFalsy();
    expect(state.summariseRan).toEqual([{ path: "notes.md" }]);
  });
});
