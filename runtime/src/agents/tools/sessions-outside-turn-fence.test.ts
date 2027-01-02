import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { claimGatewayProcessOwnership } from "../../infra/gateway-process-context.js";
import { closePlayerOneDb } from "../../player-one-db/database.js";
import { clearGatewaySessionInputRuntime, setGatewaySessionInputRuntime } from "../../plugins/runtime/index.js";
import { markPublicAgent, resetPublicChatMarksForTests } from "../../sessions/public-chat-marks.js";
import { endVoiceSession, startVoiceSession, updateVoiceSessionMetadata } from "../../voice/sessions.js";
import { UNCONFIRMED_TELEPHONY_TEAM_CHAT_REFUSAL } from "../../voice/telephony/entries.js";
import { runBeforeToolCallHook } from "../pi-tools.before-tool-call.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../policy/local-resource-principal.js";
import type { DeliverSessionInputParams } from "../session-input/types.js";
import { __testing as teamChatTesting } from "../team-chat/runtime.js";
import { closeTeamChatThreadStore, setTeamChatDbPathForTests } from "../team-chat/thread-store.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "../turn-origin.js";
import { createOperatorAskTool } from "./operator/ask.js";
import { createOperatorNotifyTool } from "./operator/notify.js";
import { OUTSIDE_TURN_ERROR_CODE, OUTSIDE_TURN_REFUSAL_MESSAGE } from "./policy/outside-turn-gate.js";
import { createSessionReportsTool } from "./session-reports-tool.js";
import { createSessionsHistoryTool } from "./sessions-history-tool.js";
import { createSessionsListTool } from "./sessions-list-tool.js";
import { __testing as resolutionTesting } from "./sessions-resolution.js";
import { createSessionsSendTool } from "./sessions-send-tool.js";
import { createSessionsSpawnTool } from "./sessions-spawn-tool.js";
import { createTeammateSendTool } from "./teammate-send-tool.js";
import { createTeammateTool } from "./teammate-tool.js";

const hoisted = vi.hoisted(() => ({
  spawnSubagentDirectMock: vi.fn(),
  notifyOperatorMock: vi.fn(),
  askOperatorMock: vi.fn(),
  getOperatorRequestMock: vi.fn(),
}));

vi.mock("../subagent-spawn.js", () => ({
  SUBAGENT_SPAWN_MODES: ["run", "session"],
  spawnSubagentDirect: (...args: unknown[]) => hoisted.spawnSubagentDirectMock(...args),
}));

vi.mock("../../channels/operator/registry.js", () => ({
  notifyOperator: (...args: unknown[]) => hoisted.notifyOperatorMock(...args),
  askOperator: (...args: unknown[]) => hoisted.askOperatorMock(...args),
  getOperatorRequest: (...args: unknown[]) => hoisted.getOperatorRequestMock(...args),
  endOperatorInlineWait: () => undefined,
}));

const ownershipKey = Symbol.for("player-one.gatewayProcessOwnership");

const UNJAILED_PUBLIC_AGENT = "unjailed-public";
const JAILED_PUBLIC_AGENT = "jailed-public";
const VISITOR_SESSION = `agent:${UNJAILED_PUBLIC_AGENT}:telegram:direct:77`;
const OWN_CHILD_SESSION = `agent:${UNJAILED_PUBLIC_AGENT}:subagent:child-1`;
const OPERATOR_MAIN = "agent:main:main";
const OPERATOR_DASHBOARD = "agent:main:dashboard:00000000-0000-4000-8000-000000000003";
const OPERATOR_AA = "agent:main:aa:00000000-0000-4000-8000-000000000001";
const OPERATOR_WEBCHAT = "agent:main:webchat:00000000-0000-4000-8000-000000000002";
const OPERATOR_MAIN_THREAD = "agent:main:main:thread:42";
const OPERATOR_CHANNEL_DM = "agent:main:telegram:direct:frank";
const OTHER_AGENT_SUBAGENT = "agent:main:subagent:other-worker";

const config = {
  agents: {
    list: [
      { id: "main" },
      { id: UNJAILED_PUBLIC_AGENT, sandbox: { mode: "off" } },
      { id: JAILED_PUBLIC_AGENT, sandbox: { mode: "all" } },
    ],
  },
  tools: {
    sessions: { visibility: "all" },
    agentToAgent: { enabled: true },
  },
} as PlayerOneConfig;

let tempDir = "";
let prevStateDir: string | undefined;
let prevConfigPath: string | undefined;
const deliverMock = vi.fn(async (_params: DeliverSessionInputParams) => ({
  deliveryId: "delivery-1",
  status: "queued" as const,
}));

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "t1209-outside-fence-"));
  prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
  prevConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
  const configPath = path.join(tempDir, "1p.json");
  fs.writeFileSync(configPath, JSON.stringify(config));
  process.env.PLAYER_ONE_STATE_DIR = tempDir;
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  invalidateAgentLocalResourcePrincipalCache();
  claimGatewayProcessOwnership();
  closePlayerOneDb();
  resetPublicChatMarksForTests();
  markPublicAgent({ agentId: UNJAILED_PUBLIC_AGENT });
  markPublicAgent({ agentId: JAILED_PUBLIC_AGENT });

  setTeamChatDbPathForTests(path.join(tempDir, "team-chat.db"));
  teamChatTesting.setAgentProjectScopeResolver(({ cfg, requesterAgentId }) => ({
    projectId: "harness-testing",
    agentIds: new Set([requesterAgentId, ...(cfg.agents?.list ?? []).map((entry) => entry.id)]),
  }));

  deliverMock.mockReset().mockResolvedValue({ deliveryId: "delivery-1", status: "queued" });
  const unused = async () => {
    throw new Error("unexpected");
  };
  setGatewaySessionInputRuntime({
    deliver: deliverMock,
    ensureTarget: unused,
    cancel: unused,
    deliveryStatus: unused,
  });

  hoisted.spawnSubagentDirectMock.mockReset().mockResolvedValue({
    status: "accepted",
    childSessionKey: OWN_CHILD_SESSION,
    runId: "run-child",
  });
  hoisted.notifyOperatorMock.mockReset().mockResolvedValue({
    notifiedChannels: ["inbox"],
    failedChannels: [],
  });
  hoisted.askOperatorMock.mockReset().mockResolvedValue({
    requestId: "req-1",
    token: "tok-1",
    notifiedChannels: ["inbox"],
    failedChannels: [],
  });
  hoisted.getOperatorRequestMock.mockReset().mockReturnValue({
    id: "req-1",
    status: "answered",
    answer: "approved",
    answeredVia: "inbox",
  });

  resolutionTesting.setDepsForTest({
    callGateway: (async (request: { method: string; params?: Record<string, unknown> }) => {
      if (request.method === "sessions.list" && request.params?.spawnedBy === VISITOR_SESSION) {
        return { sessions: [{ key: OWN_CHILD_SESSION }] };
      }
      return { sessions: [] };
    }) as never,
  });
});

afterEach(() => {
  clearGatewaySessionInputRuntime();
  closeTeamChatThreadStore();
  setTeamChatDbPathForTests(null);
  teamChatTesting.setAgentProjectScopeResolver();
  resolutionTesting.setDepsForTest();
  resetRunTurnOriginsForTest();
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
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("T-1209: outside turns on unjailed once-public agent cannot read or post into operator chats", () => {
  it("blocks oc_sessions_history and oc_sessions_send at the dispatch gate for an unjailed once-public agent", async () => {
    holdRunTurnOrigin("run-visitor-1", { origin: "direct", passedOn: false }, VISITOR_SESSION);
    for (const toolName of ["oc_sessions_history", "oc_sessions_list", "oc_sessions_send", "oc_sessions_spawn"]) {
      const outcome = await runBeforeToolCallHook({
        toolName,
        params: { sessionKey: OPERATOR_MAIN },
        ctx: {
          agentId: UNJAILED_PUBLIC_AGENT,
          sessionKey: VISITOR_SESSION,
          runId: "run-visitor-1",
          sandboxed: false,
        },
      });
      expect(outcome, toolName).toEqual({
        blocked: true,
        code: OUTSIDE_TURN_ERROR_CODE,
        reason: OUTSIDE_TURN_REFUSAL_MESSAGE,
      });
    }
  });

  it("fences sessions_history on an outside turn to the requester's own session tree (defence in depth)", async () => {
    holdRunTurnOrigin("run-hist-outside", { origin: "direct", passedOn: false }, VISITOR_SESSION);
    const gatewaySpy = vi.fn(async () => ({
      found: true,
      messages: [{ role: "user", content: "operator private note" }],
    }));
    const tool = createSessionsHistoryTool({
      agentSessionKey: VISITOR_SESSION,
      runId: "run-hist-outside",
      sandboxed: false,
      config,
      callGateway: gatewaySpy as never,
    });

    const denied = (await tool.execute("c1", { sessionKey: OPERATOR_MAIN })).details as Record<string, unknown>;
    expect(denied.status).toBe("forbidden");
    expect(gatewaySpy).not.toHaveBeenCalled();

    // Own spawned child remains readable.
    const ownChild = (await tool.execute("c2", { sessionKey: OWN_CHILD_SESSION })).details as Record<string, unknown>;
    expect(ownChild.status).toBeUndefined();
    expect(gatewaySpy).toHaveBeenCalledTimes(1);
  });

  it("keeps keys hidden in history and reports on an outside turn, and gives an inside turn the text as written", async () => {
    const text = `The vendor key is ${["sk", "fixture0006abcdef"].join("-")}.`;
    const callGateway = vi.fn(async () => ({
      found: true,
      messages: [{ role: "user", content: text }],
      reports: [{ sessionKey: OWN_CHILD_SESSION, operationId: "op-1", report: text }],
    })) as never;
    holdRunTurnOrigin("run-keys-outside", { origin: "direct", passedOn: false }, VISITOR_SESSION);
    holdRunTurnOrigin("run-keys-inside", { origin: "operator", passedOn: false }, VISITOR_SESSION);
    const read = async (runId: string) => {
      const options = { agentSessionKey: VISITOR_SESSION, runId, sandboxed: false, config, callGateway };
      const args = { sessionKey: OWN_CHILD_SESSION };
      const history = (await createSessionsHistoryTool(options).execute("c1", args)).details;
      const reports = (await createSessionReportsTool(options).execute("c2", args)).details;
      return [JSON.stringify(history), JSON.stringify(reports)];
    };

    for (const shown of await read("run-keys-outside")) {
      expect(shown).toContain("The vendor key is ");
      expect(shown).not.toContain(text);
    }
    for (const shown of await read("run-keys-inside")) {
      expect(shown).toContain(text);
    }
  });

  it("fences sessions_list on an outside turn so scope=instance is refused and tree excludes operator chats", async () => {
    holdRunTurnOrigin("run-list-outside", { origin: "contact", passedOn: false }, VISITOR_SESSION);
    const gatewaySpy = vi.fn(async () => ({
      sessions: [{ key: OPERATOR_MAIN }, { key: OWN_CHILD_SESSION }],
      total: 2,
    }));
    const tool = createSessionsListTool({
      agentSessionKey: VISITOR_SESSION,
      runId: "run-list-outside",
      sandboxed: false,
      config,
      callGateway: gatewaySpy as never,
      readTree: () => ({
        sessionKey: VISITOR_SESSION,
        nodes: [
          {
            key: OWN_CHILD_SESSION,
            parentKey: VISITOR_SESSION,
            depth: 1,
            agentId: UNJAILED_PUBLIC_AGENT,
            kind: "subagent",
            state: "idle",
          },
        ],
        truncated: false,
      }),
    });

    const denied = (await tool.execute("c1", { scope: "instance" })).details as Record<string, unknown>;
    expect(denied.status).toBe("forbidden");
    expect(gatewaySpy).not.toHaveBeenCalled();

    const treeRes = (await tool.execute("c2", { scope: "tree", full: true })).details as {
      sessions?: Array<{ key: string }>;
    };
    expect(treeRes.sessions?.map((s) => s.key)).toEqual([OWN_CHILD_SESSION]);
  });

  it("fences session_reports on an outside turn from reading agent:main:main", async () => {
    holdRunTurnOrigin("run-reports-outside", { origin: "direct", passedOn: false }, VISITOR_SESSION);
    const gatewaySpy = vi.fn(async () => ({ reports: [] }));
    const tool = createSessionReportsTool({
      agentSessionKey: VISITOR_SESSION,
      runId: "run-reports-outside",
      sandboxed: false,
      config,
      callGateway: gatewaySpy as never,
    });

    const denied = (await tool.execute("c1", { sessionKey: OPERATOR_MAIN })).details as Record<string, unknown>;
    expect(denied.status).toBe("forbidden");
    expect(gatewaySpy).not.toHaveBeenCalled();
  });

  it("fences sessions_send on an outside turn from posting into agent:main:main while allowing own child", async () => {
    holdRunTurnOrigin("run-send-outside", { origin: "direct", passedOn: false }, VISITOR_SESSION);
    const tool = createSessionsSendTool({
      agentSessionKey: VISITOR_SESSION,
      runId: "run-send-outside",
      sandboxed: false,
      config,
      callGateway: vi.fn(async () => ({ ok: true })) as never,
      loadSessionEntry: ((key: string) => ({
        cfg: {},
        storePath: "",
        store: {},
        entry: {
          sessionId: `s-${key}`,
          updatedAt: 1,
          ...(key === OWN_CHILD_SESSION ? { spawnedBy: VISITOR_SESSION } : {}),
        },
        canonicalKey: key,
      })) as never,
    });

    const denied = (await tool.execute("c1", { sessionKey: OPERATOR_MAIN, message: "leak" })).details as Record<
      string,
      unknown
    >;
    expect(denied.status).toBe("forbidden");

    // Another agent's :subagent: (allowed by teammate relay shape) is still refused by sessions_send's tree fence.
    const deniedOtherSubagent = (await tool.execute("c1b", { sessionKey: OTHER_AGENT_SUBAGENT, message: "pivot" }))
      .details as Record<string, unknown>;
    expect(deniedOtherSubagent.status).toBe("forbidden");
    expect(deliverMock).not.toHaveBeenCalled();

    const ownChild = (await tool.execute("c2", { sessionKey: OWN_CHILD_SESSION, message: "status" })).details as Record<
      string,
      unknown
    >;
    expect(ownChild.status).toBe("accepted");
    expect(deliverMock).toHaveBeenCalledTimes(1);
  });

  it("fences sessions_spawn on an outside turn from spawning under another agent (main)", async () => {
    holdRunTurnOrigin("run-spawn-outside", { origin: "direct", passedOn: false }, VISITOR_SESSION);
    const tool = createSessionsSpawnTool({
      agentSessionKey: VISITOR_SESSION,
      runId: "run-spawn-outside",
      sandboxed: false,
    });

    const denied = (await tool.execute("c1", { task: "read main", taskType: "general", agentId: "main" }))
      .details as Record<string, unknown>;
    expect(denied.status).toBe("forbidden");
    expect(hoisted.spawnSubagentDirectMock).not.toHaveBeenCalled();

    // Spawning under the requester's own agent remains allowed inside its tree.
    const own = (await tool.execute("c2", { task: "helper", taskType: "general" })).details as Record<string, unknown>;
    expect(own.status).toBe("accepted");
    expect(hoisted.spawnSubagentDirectMock).toHaveBeenCalledTimes(1);
  });

  it("refuses teammate and teammate_send from an outside turn targeting any non-subagent/acp out-of-tree chat", async () => {
    holdRunTurnOrigin("run-teammate-outside", { origin: "direct", passedOn: false }, VISITOR_SESSION);
    const commonOpts = {
      agentSessionKey: VISITOR_SESSION,
      runId: "run-teammate-outside",
      sandboxed: false,
      config,
      callGateway: vi.fn(async () => ({ ok: true })) as never,
      loadSessionEntry: ((key: string) => ({
        cfg: {},
        storePath: "",
        store: {},
        entry: {
          sessionId: `s-${key}`,
          updatedAt: 1,
          ...(key === OWN_CHILD_SESSION ? { spawnedBy: VISITOR_SESSION } : {}),
        },
        canonicalKey: key,
      })) as never,
    };
    const teammate = createTeammateTool(commonOpts);
    const teammateSend = createTeammateSendTool(commonOpts);

    for (const target of [
      OPERATOR_MAIN,
      OPERATOR_DASHBOARD,
      OPERATOR_AA,
      OPERATOR_WEBCHAT,
      OPERATOR_MAIN_THREAD,
      OPERATOR_CHANNEL_DM,
    ]) {
      const tRes = (await teammate.execute("t1", { action: "send", sessionKey: target, message: "hi" }))
        .details as Record<string, unknown>;
      expect(tRes.status, `teammate->${target}`).toBe("forbidden");

      const sRes = (await teammateSend.execute("s1", { sessionKey: target, message: "hi" })).details as Record<
        string,
        unknown
      >;
      expect(sRes.status, `teammate_send->${target}`).toBe("forbidden");
    }
    expect(deliverMock).not.toHaveBeenCalled();
  });

  it("fences teammate and teammate_send to own tree for unconfirmed PIN telephony turns, unlocks after PIN, and leaves ordinary outside turns unchanged (P2-2)", async () => {
    const HOLDING_SESSION = "agent:main:voice:call-hold-p2-2";
    const HOLDING_CHILD = "agent:main:subagent:holding-child-1";
    const RELAY_TARGET = "agent:main:subagent:relay-lead";
    const relayConfig = {
      ...config,
      agents: {
        ...config.agents,
        defaults: { outsideRelayTargets: [RELAY_TARGET] },
      },
    } as PlayerOneConfig;

    startVoiceSession({
      agentId: "main",
      sessionKey: HOLDING_SESSION,
      callId: "call-hold-p2-2",
      transport: "telephony",
      startedByOrigin: "phone",
      metadata: {
        lineId: "line_p2_2",
        direction: "inbound",
        from: "+447400123456",
        provider: "vapi",
        ownerNumber: true,
        holdingTargetSessionKey: OPERATOR_MAIN,
      },
    });
    resolutionTesting.setDepsForTest({
      callGateway: (async (request: { method: string; params?: Record<string, unknown> }) => {
        if (request.method === "sessions.list" && request.params?.spawnedBy === HOLDING_SESSION) {
          return { sessions: [{ key: HOLDING_CHILD }] };
        }
        if (request.method === "sessions.list" && request.params?.spawnedBy === VISITOR_SESSION) {
          return { sessions: [{ key: OWN_CHILD_SESSION }] };
        }
        return { sessions: [] };
      }) as never,
    });
    try {
      const loadSessionEntry = ((key: string) => ({
        cfg: relayConfig,
        storePath: "",
        store: {},
        entry: {
          sessionId: `s-${key}`,
          updatedAt: 1,
          ...(key === HOLDING_CHILD ? { spawnedBy: HOLDING_SESSION } : {}),
          ...(key === OWN_CHILD_SESSION ? { spawnedBy: VISITOR_SESSION } : {}),
        },
        canonicalKey: key,
      })) as never;

      // 1) Unconfirmed holding-chat turn: send to agent:main:main (and even an outsideRelayTarget) is REFUSED with the PIN line.
      holdRunTurnOrigin("run-hold-unconfirmed", { origin: "phone", passedOn: false }, HOLDING_SESSION);
      const holdOpts = {
        agentSessionKey: HOLDING_SESSION,
        runId: "run-hold-unconfirmed",
        sandboxed: false,
        config: relayConfig,
        callGateway: vi.fn(async () => ({ ok: true })) as never,
        loadSessionEntry,
      };
      const holdTeammate = createTeammateTool(holdOpts);
      const holdSend = createTeammateSendTool(holdOpts);

      for (const target of [OPERATOR_MAIN, OPERATOR_AA, RELAY_TARGET]) {
        const tRes = (
          await holdTeammate.execute("ht-1", {
            action: "send",
            sessionKey: target,
            message: "what did the operator do?",
          })
        ).details as Record<string, unknown>;
        expect(tRes, `teammate->${target}`).toMatchObject({
          status: "forbidden",
          error: UNCONFIRMED_TELEPHONY_TEAM_CHAT_REFUSAL,
        });
        const sRes = (await holdSend.execute("hs-1", { sessionKey: target, message: "what did the operator do?" }))
          .details as Record<string, unknown>;
        expect(sRes, `teammate_send->${target}`).toMatchObject({
          status: "forbidden",
          error: UNCONFIRMED_TELEPHONY_TEAM_CHAT_REFUSAL,
        });
      }
      expect(deliverMock).not.toHaveBeenCalled();

      // Send to its OWN child session is ALLOWED while unconfirmed.
      const childRes = (
        await holdSend.execute("hs-child", { sessionKey: HOLDING_CHILD, message: "check public opening hours" })
      ).details as Record<string, unknown>;
      expect(childRes.status).toBe("accepted");
      expect(deliverMock).toHaveBeenCalledTimes(1);
      deliverMock.mockClear();

      // 2) Same call AFTER PIN confirmation: send to agent:main:main is ALLOWED.
      updateVoiceSessionMetadata(HOLDING_SESSION, { ownerAuthority: true });
      holdRunTurnOrigin("run-hold-confirmed", { origin: "operator", passedOn: false }, HOLDING_SESSION);
      const confirmedOpts = {
        ...holdOpts,
        runId: "run-hold-confirmed",
        senderIsOwner: true,
      };
      const confirmedSend = createTeammateSendTool(confirmedOpts);
      const afterPin = (
        await confirmedSend.execute("hs-after-pin", { sessionKey: OPERATOR_MAIN, message: "check operator notes" })
      ).details as Record<string, unknown>;
      expect(afterPin.status).toBe("accepted");
      expect(deliverMock).toHaveBeenCalledTimes(1);
      deliverMock.mockClear();

      // 3) Ordinary contact's outside turn: unchanged (still reaches configured outsideRelayTargets).
      holdRunTurnOrigin("run-contact-outside", { origin: "direct", passedOn: false }, VISITOR_SESSION);
      const contactSend = createTeammateSendTool({
        agentSessionKey: VISITOR_SESSION,
        runId: "run-contact-outside",
        sandboxed: false,
        config: relayConfig,
        callGateway: vi.fn(async () => ({ ok: true })) as never,
        loadSessionEntry,
      });
      const relayOk = (await contactSend.execute("cs-relay", { sessionKey: RELAY_TARGET, message: "contact inquiry" }))
        .details as Record<string, unknown>;
      expect(relayOk.status).toBe("accepted");
      expect(deliverMock).toHaveBeenCalledTimes(1);
    } finally {
      endVoiceSession({ sessionKey: HOLDING_SESSION });
    }
  });

  it("keeps operator_notify and operator_ask working on outside turns of an unjailed once-public agent, while jailed agent still refuses operator_notify", async () => {
    holdRunTurnOrigin("run-route-outside", { origin: "direct", passedOn: false }, VISITOR_SESSION);

    for (const toolName of ["operator_notify", "operator_ask"]) {
      const hook = await runBeforeToolCallHook({
        toolName,
        params: {},
        ctx: {
          agentId: UNJAILED_PUBLIC_AGENT,
          sessionKey: VISITOR_SESSION,
          runId: "run-route-outside",
          sandboxed: false,
        },
      });
      expect(hook.blocked, toolName).toBe(false);
    }

    const notify = createOperatorNotifyTool(UNJAILED_PUBLIC_AGENT, VISITOR_SESSION);
    const notifyRes = await notify.execute("n1", { message: "Visitor asked for pricing", urgency: "normal" });
    expect(JSON.parse(notifyRes.content[0].text)).toMatchObject({ notified: true, channels: ["inbox"] });
    expect(hoisted.notifyOperatorMock).toHaveBeenCalledTimes(1);

    const ask = createOperatorAskTool(UNJAILED_PUBLIC_AGENT, VISITOR_SESSION);
    const askRes = await ask.execute("a1", { question: "Approve visitor discount?" });
    expect(JSON.parse(askRes.content[0].text)).toMatchObject({ status: "answered", answer: "approved" });
    expect(hoisted.askOperatorMock).toHaveBeenCalledTimes(1);

    // Currently jailed public agent's behaviour is unchanged: operator_notify stays refused.
    const jailedNotify = createOperatorNotifyTool(
      JAILED_PUBLIC_AGENT,
      `agent:${JAILED_PUBLIC_AGENT}:telegram:direct:9`,
    );
    await expect(jailedNotify.execute("n2", { message: "hello", urgency: "normal" })).rejects.toThrow(
      /not available to a sandboxed agent/,
    );
  });
});
