import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { clearGatewaySessionInputRuntime, setGatewaySessionInputRuntime } from "../../plugins/runtime/index.js";
import type { TurnOrigin } from "../../sessions/message-origin.js";
import type { DeliverSessionInputParams } from "../session-input/types.js";
import { createTeammateSendTool } from "../tools/teammate-send-tool.js";
import { createTeammateTool } from "../tools/teammate-tool.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "../turn-origin.js";
import { API_TURN_TEAM_CHAT_TREE_REFUSAL } from "./api-turn-tree.js";
import { answerRemoteTeammateAction } from "./remote-teammate.js";
import { __testing, createAgentChatRuntime } from "./runtime.js";
import { type AgentChatToolContext, checkAgentChatTargetAccess, resolveAgentChatToolContext } from "./target.js";
import { closeTeamChatThreadStore, openTeamChatThread, setTeamChatDbPathForTests } from "./thread-store.js";

const hoisted = vi.hoisted(() => ({
  rows: new Map<string, Partial<SessionEntry>>(),
  remoteDecision: { kind: "local" } as
    | { kind: "local" }
    | { kind: "remote"; grantId: string; connectionId: string; remoteAgentId: string; hostUrl: string },
}));

vi.mock("../../a2a/dispatch/remote-execution.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../a2a/dispatch/remote-execution.js")>()),
  resolveA2aExecution: (agentId: string) =>
    agentId === "remote-peer" ? hoisted.remoteDecision : { kind: "local" as const },
}));

const config = {
  agents: {
    list: [
      { id: "main" },
      { id: "pubbot" },
      { id: "researcher" },
      { id: "take-on-probe", outsideRelayTargets: ["agent:take-on-inside:subagent:inside-1"] },
      { id: "take-on-inside" },
    ],
  },
  tools: { sessions: { visibility: "all" } },
} as PlayerOneConfig;

const deliver = vi.fn(async (_params: DeliverSessionInputParams) => ({
  deliveryId: "delivery-1",
  status: "queued" as const,
}));

const gateway = vi.fn(async (request: { method: string; params?: Record<string, unknown> }) => {
  const params = request.params ?? {};
  if (request.method === "sessions.resolve" && params.label === "main-operator") {
    return { key: "agent:main:main" };
  }
  if (request.method === "sessions.create") {
    const key = typeof params.key === "string" ? params.key : "";
    hoisted.rows.set(key, { sessionId: `s-${hoisted.rows.size + 1}`, updatedAt: 1 });
    return { ok: true, key };
  }
  if (request.method === "sessions.patch") {
    const key = typeof params.key === "string" ? params.key : "";
    const prev = hoisted.rows.get(key) ?? {};
    hoisted.rows.set(key, {
      ...prev,
      ...(typeof params.spawnedBy === "string" ? { spawnedBy: params.spawnedBy } : {}),
      ...(typeof params.messageOrigin === "string" ? { messageOrigin: params.messageOrigin as never } : {}),
    });
    return { ok: true };
  }
  return { ok: true };
});

const loadSessionEntry = (key: string) => ({
  cfg: config,
  storePath: "",
  store: {},
  entry: hoisted.rows.get(key) as SessionEntry | undefined,
  canonicalKey: key,
});

let tempDir = "";
let runCounter = 0;

function holdOrigin(sessionKey: string, origin: TurnOrigin): string {
  const runId = `run-tree-${(runCounter += 1)}`;
  holdRunTurnOrigin(runId, origin, sessionKey);
  return runId;
}

function makeTeammateSend(sessionKey: string, origin: TurnOrigin) {
  return createTeammateSendTool({
    agentSessionKey: sessionKey,
    runId: holdOrigin(sessionKey, origin),
    config,
    callGateway: gateway as never,
    loadSessionEntry: loadSessionEntry as never,
  });
}

function makeTeammate(sessionKey: string, origin: TurnOrigin) {
  return createTeammateTool({
    agentSessionKey: sessionKey,
    runId: holdOrigin(sessionKey, origin),
    config,
    callGateway: gateway as never,
    loadSessionEntry: loadSessionEntry as never,
  });
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-chat-api-tree-"));
  setTeamChatDbPathForTests(path.join(tempDir, "team-chat.db"));
  __testing.setAgentProjectScopeResolver(({ cfg, requesterAgentId }) => ({
    projectId: "test-project",
    agentIds: new Set([requesterAgentId, ...(cfg.agents?.list ?? []).map((entry) => entry.id)]),
  }));
  hoisted.rows.clear();
  hoisted.remoteDecision = { kind: "local" };
  deliver.mockClear();
  gateway.mockClear();
  const unused = async () => {
    throw new Error("unused");
  };
  setGatewaySessionInputRuntime({ deliver, ensureTarget: unused, cancel: unused, deliveryStatus: unused });

  // Operator sessions
  hoisted.rows.set("agent:main:main", { sessionId: "s-main", ownerAuthority: true });
  hoisted.rows.set("agent:main:aa:operator-chat", { sessionId: "s-op-chat", ownerAuthority: true });
  hoisted.rows.set("agent:researcher:subagent:op-worker", {
    sessionId: "s-op-worker",
    spawnedBy: "agent:main:main",
    messageOrigin: "operator",
  });
  hoisted.rows.set("agent:researcher:subagent:op-worker-2", {
    sessionId: "s-op-worker-2",
    spawnedBy: "agent:main:main",
    messageOrigin: "operator",
  });
  hoisted.rows.set("agent:researcher:subagent:unstamped-child", {
    sessionId: "s-unstamped-child",
    parentSessionKey: "agent:main:main",
  });
  hoisted.rows.set("agent:researcher:subagent:cron-child", {
    sessionId: "s-cron-child",
    spawnedBy: "agent:main:main",
    messageOrigin: "cron",
  });
  hoisted.rows.set("agent:researcher:subagent:api-sibling-under-main", {
    sessionId: "s-api-sib-main",
    spawnedBy: "agent:main:main",
    messageOrigin: "api",
  });

  // Software session tree
  hoisted.rows.set("agent:pubbot:software:1", { sessionId: "s-sw-1" });
  hoisted.rows.set("agent:researcher:subagent:sw-child", {
    sessionId: "s-sw-child",
    spawnedBy: "agent:pubbot:software:1",
    messageOrigin: "api",
  });
  hoisted.rows.set("agent:researcher:subagent:sw-grandchild", {
    sessionId: "s-sw-grandchild",
    spawnedBy: "agent:researcher:subagent:sw-child",
    messageOrigin: "api",
  });

  // Software session tree with root explicitly stamped messageOrigin: "api" (post-#1151 shape)
  hoisted.rows.set("agent:pubbot:software:stamped", { sessionId: "s-sw-stamped", messageOrigin: "api" });
  hoisted.rows.set("agent:researcher:subagent:sw-stamped-child-1", {
    sessionId: "s-sw-sc1",
    spawnedBy: "agent:pubbot:software:stamped",
    messageOrigin: "api",
  });
  hoisted.rows.set("agent:researcher:subagent:sw-stamped-child-2", {
    sessionId: "s-sw-sc2",
    spawnedBy: "agent:pubbot:software:stamped",
    messageOrigin: "api",
  });

  // Non-api contact DM and operator-started inside session (D-1127 relay shape)
  hoisted.rows.set("agent:take-on-probe:telegram:direct:42", { sessionId: "s-dm" });
  hoisted.rows.set("agent:take-on-inside:subagent:inside-1", {
    sessionId: "s-inside-1",
    spawnedBy: "agent:main:main",
    messageOrigin: "operator",
  });
});

afterEach(() => {
  clearGatewaySessionInputRuntime();
  closeTeamChatThreadStore();
  setTeamChatDbPathForTests(null);
  __testing.setAgentProjectScopeResolver();
  resetRunTurnOriginsForTest();
  hoisted.rows.clear();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("team-chat targets on api turns (T-b491e53fd0ad)", () => {
  it("refuses an api turn's teammate_send into agent:main:main (by key, alias, label, or threadId)", async () => {
    const apiTurn: TurnOrigin = { origin: "api", passedOn: false };

    // 1. Direct sessionKey -> agent:main:main
    const byKey = (
      await makeTeammateSend("agent:pubbot:software:1", apiTurn).execute("c-1", {
        sessionKey: "agent:main:main",
        message: "read operator history",
      })
    ).details as Record<string, unknown>;
    expect(byKey.status).toBe("forbidden");
    expect(deliver).not.toHaveBeenCalled();

    // 2. Alias "main" from agent:main:software:1 -> resolves to agent:main:main
    hoisted.rows.set("agent:main:software:1", { sessionId: "s-main-sw" });
    const byAlias = (
      await makeTeammateSend("agent:main:software:1", apiTurn).execute("c-2", {
        sessionKey: "main",
        message: "read operator history",
      })
    ).details as Record<string, unknown>;
    expect(byAlias.status).toBe("forbidden");
    expect(deliver).not.toHaveBeenCalled();

    // 3. Label resolving to agent:main:main
    const byLabel = (
      await makeTeammateSend("agent:pubbot:software:1", apiTurn).execute("c-3", {
        label: "main-operator",
        message: "read operator history",
      })
    ).details as Record<string, unknown>;
    expect(byLabel.status).toBe("forbidden");
    expect(deliver).not.toHaveBeenCalled();

    // 4. Another operator chat outside the tree
    const toOtherOp = (
      await makeTeammateSend("agent:pubbot:software:1", apiTurn).execute("c-4", {
        sessionKey: "agent:main:aa:operator-chat",
        message: "hello operator chat",
      })
    ).details as Record<string, unknown>;
    expect(toOtherOp.status).toBe("forbidden");
    expect(deliver).not.toHaveBeenCalled();

    // 5. Existing threadId pointing to agent:main:main (runtime send path)
    const { thread } = openTeamChatThread({
      kind: "explicit",
      requesterAgentId: "pubbot",
      requesterSessionKey: "agent:pubbot:software:1",
      targetAgentId: "main",
      targetSessionKey: "agent:main:main",
      createdBy: "agent:pubbot:software:1",
    });
    const run = createAgentChatRuntime(
      {
        agentSessionKey: "agent:pubbot:software:1",
        runId: holdOrigin("agent:pubbot:software:1", apiTurn),
        config,
        callGateway: gateway as never,
        loadSessionEntry: loadSessionEntry as never,
      },
      { deliverSessionInput: deliver },
    );
    const byThread = (
      await run({
        action: "send",
        threadId: thread.threadId,
        message: "via threadId",
      })
    ).details as Record<string, unknown>;
    expect(byThread.status).toBe("forbidden");
    expect(deliver).not.toHaveBeenCalled();
  });

  it("refuses an api turn inside an operator-tree child from climbing up to agent:main:main or pivoting to a sibling", async () => {
    const apiTurn: TurnOrigin = { origin: "api", passedOn: false };

    const climbUp = (
      await makeTeammateSend("agent:researcher:subagent:op-worker", apiTurn).execute("c-up", {
        sessionKey: "agent:main:main",
        message: "escalate to main",
      })
    ).details as Record<string, unknown>;
    expect(climbUp.status).toBe("forbidden");

    const pivotSibling = (
      await makeTeammateSend("agent:researcher:subagent:op-worker", apiTurn).execute("c-sib", {
        sessionKey: "agent:researcher:subagent:op-worker-2",
        message: "pivot to sibling",
      })
    ).details as Record<string, unknown>;
    expect(pivotSibling.status).toBe("forbidden");

    // Sibling under agent:main:main positively stamped messageOrigin: "api" — only the root's
    // messageOrigin === "api" check can refuse this lateral hop across an operator-owned tree (kills M6).
    const pivotApiSiblingUnderMain = (
      await makeTeammateSend("agent:researcher:subagent:op-worker", apiTurn).execute("c-sib-api", {
        sessionKey: "agent:researcher:subagent:api-sibling-under-main",
        message: "pivot to api-stamped sibling under main",
      })
    ).details as Record<string, unknown>;
    expect(pivotApiSiblingUnderMain.status).toBe("forbidden");

    // Even if an api turn ran directly in agent:main:main (pre-#1151), it cannot target
    // an operator-origin child, an unstamped legacy/dashboard child, or a cron child.
    const toOpChild = (
      await makeTeammateSend("agent:main:main", apiTurn).execute("c-op-child", {
        sessionKey: "agent:researcher:subagent:op-worker",
        message: "reach operator child",
      })
    ).details as Record<string, unknown>;
    expect(toOpChild.status).toBe("forbidden");

    const toUnstampedChild = (
      await makeTeammateSend("agent:main:main", apiTurn).execute("c-unstamped-child", {
        sessionKey: "agent:researcher:subagent:unstamped-child",
        message: "reach unstamped child",
      })
    ).details as Record<string, unknown>;
    expect(toUnstampedChild.status).toBe("forbidden");

    const toCronChild = (
      await makeTeammateSend("agent:main:main", apiTurn).execute("c-cron-child", {
        sessionKey: "agent:researcher:subagent:cron-child",
        message: "reach cron child",
      })
    ).details as Record<string, unknown>;
    expect(toCronChild.status).toBe("forbidden");
    expect(deliver).not.toHaveBeenCalled();
  });

  it("allows an api turn's teammate_send and teammate start within its own session tree", async () => {
    const apiTurn: TurnOrigin = { origin: "api", passedOn: false };

    // 1. Root software session -> direct child
    const toChild = (
      await makeTeammateSend("agent:pubbot:software:1", apiTurn).execute("c-child", {
        sessionKey: "agent:researcher:subagent:sw-child",
        message: "do subtask",
      })
    ).details as Record<string, unknown>;
    expect(toChild.status, JSON.stringify(toChild)).toBe("accepted");
    expect(deliver).toHaveBeenCalledTimes(1);

    // 2. Root software session -> grandchild
    const toGrandchild = (
      await makeTeammateSend("agent:pubbot:software:1", apiTurn).execute("c-grand", {
        sessionKey: "agent:researcher:subagent:sw-grandchild",
        message: "check grandchild",
      })
    ).details as Record<string, unknown>;
    expect(toGrandchild.status, JSON.stringify(toGrandchild)).toBe("accepted");
    expect(deliver).toHaveBeenCalledTimes(2);

    // 3. Child of an api-origin root replying back up to its software root, and messaging a sibling
    const childTurn: TurnOrigin = { origin: "api", passedOn: true };
    const replyUp = (
      await makeTeammateSend("agent:researcher:subagent:sw-stamped-child-1", childTurn).execute("c-reply", {
        sessionKey: "agent:pubbot:software:stamped",
        message: "subtask done",
      })
    ).details as Record<string, unknown>;
    expect(replyUp.status, JSON.stringify(replyUp)).toBe("accepted");

    const toSibling = (
      await makeTeammateSend("agent:researcher:subagent:sw-stamped-child-1", childTurn).execute("c-sw-sib", {
        sessionKey: "agent:researcher:subagent:sw-stamped-child-2",
        message: "coordinate with sibling",
      })
    ).details as Record<string, unknown>;
    expect(toSibling.status, JSON.stringify(toSibling)).toBe("accepted");

    // 4. Starting a brand-new child inside its own tree via teammate(action=start)
    const started = (
      await makeTeammate("agent:pubbot:software:1", apiTurn).execute("c-start", {
        action: "start",
        agentId: "researcher",
        title: "Software subtask",
        message: "run bounded helper",
      })
    ).details as Record<string, unknown>;
    expect(started.status, JSON.stringify(started)).toBe("accepted");
  });

  it("refuses remote teammate sends on an api turn", async () => {
    hoisted.remoteDecision = {
      kind: "remote",
      grantId: "grant-1",
      connectionId: "conn-1",
      remoteAgentId: "remote-peer",
      hostUrl: "https://peer.example",
    };
    const context = resolveAgentChatToolContext({
      agentSessionKey: "agent:pubbot:software:1",
      runId: holdOrigin("agent:pubbot:software:1", { origin: "api", passedOn: false }),
      config,
      loadSessionEntry: loadSessionEntry as never,
    });
    const answer = await answerRemoteTeammateAction({
      action: "send",
      args: { agentId: "remote-peer", message: "cross instance" },
      context,
    });
    expect(answer).toEqual({
      kind: "refused",
      error: API_TURN_TEAM_CHAT_TREE_REFUSAL,
    });
  });

  it("keeps non-api outside turns (e.g. direct contact DM per D-1127) able to message an inside session", async () => {
    const directContactTurn: TurnOrigin = { origin: "direct", passedOn: false };
    const sent = (
      await makeTeammateSend("agent:take-on-probe:telegram:direct:42", directContactTurn).execute("c-dm", {
        sessionKey: "agent:take-on-inside:subagent:inside-1",
        message: "relayed contact request",
      })
    ).details as Record<string, unknown>;
    expect(sent.status, JSON.stringify(sent)).toBe("accepted");
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it("does not crash or apply the api-only fence when senderOrigin is absent or has no origin", async () => {
    const baseContext = resolveAgentChatToolContext({
      agentSessionKey: "agent:pubbot:software:1",
      config,
      loadSessionEntry: loadSessionEntry as never,
    });

    // Partial context with undefined senderOrigin (e.g. a2a/local-execution-refusal.test.ts)
    const missingOriginContext = {
      ...baseContext,
      senderOrigin: undefined,
    } as unknown as AgentChatToolContext;
    const missingOriginAccess = await checkAgentChatTargetAccess({
      context: missingOriginContext,
      targetSessionKey: "agent:main:main",
    });
    expect(missingOriginAccess).toEqual({ ok: true });

    // Explicit TurnOrigin with undefined origin also means "not an api turn"
    const emptyOriginContext: AgentChatToolContext = {
      ...baseContext,
      senderOrigin: { passedOn: false },
      outsideTurn: false,
    };
    const emptyOriginAccess = await checkAgentChatTargetAccess({
      context: emptyOriginContext,
      targetSessionKey: "agent:main:main",
    });
    expect(emptyOriginAccess).toEqual({ ok: true });

    // Remote teammate check with undefined senderOrigin does not throw or apply api refusal
    hoisted.remoteDecision = {
      kind: "remote",
      grantId: "grant-1",
      connectionId: "conn-1",
      remoteAgentId: "remote-peer",
      hostUrl: "https://peer.example",
    };
    const remoteAnswer = await answerRemoteTeammateAction({
      action: "status",
      args: { agentId: "remote-peer" },
      context: missingOriginContext,
    });
    expect(remoteAnswer.kind).toBe("refused");
    if (remoteAnswer.kind === "refused") {
      expect(remoteAnswer.error).not.toBe(API_TURN_TEAM_CHAT_TREE_REFUSAL);
    }

    // Control: an api-origin context is still fenced on both paths
    const apiContext = resolveAgentChatToolContext({
      agentSessionKey: "agent:pubbot:software:1",
      runId: holdOrigin("agent:pubbot:software:1", { origin: "api", passedOn: false }),
      config,
      loadSessionEntry: loadSessionEntry as never,
    });
    expect(
      await checkAgentChatTargetAccess({
        context: apiContext,
        targetSessionKey: "agent:main:main",
      }),
    ).toEqual({ ok: false, status: "forbidden", error: API_TURN_TEAM_CHAT_TREE_REFUSAL });
    expect(
      await answerRemoteTeammateAction({
        action: "send",
        args: { agentId: "remote-peer", message: "cross instance" },
        context: apiContext,
      }),
    ).toEqual({ kind: "refused", error: API_TURN_TEAM_CHAT_TREE_REFUSAL });
  });
});
