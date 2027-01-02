/**
 * Real-store, real-runtime integration tests for fencing outside turns on the
 * remote-teammate and hosted-peer-send paths (T-1209).
 *
 * Proves:
 * 1. Non-api outside turns (contact DM `direct`, `group`, `contact`, public/hosted
 *    `remote`, `hook`, `cron`, non-owner `phone`, and unstamped `runId`s) are
 *    refused by `answerRemoteTeammateAction` (via `isOutsideTurnForGate`) and
 *    never reach the connected instance's send path (`teammate` and `teammate_send`).
 * 2. `api` outside turns keep `API_TURN_TEAM_CHAT_TREE_REFUSAL`.
 * 3. Operator turns (`origin: "operator"`) and direct owner phone turns are unchanged.
 * 4. A reply on a thread a remote agent opened to this hosted chat (`role === "server"`,
 *    `hosted-peer-send.ts`) keeps working on that remote peer's turn, while contact
 *    DMs and non-remote outside turns (`api`/`hook`/`direct`) are refused.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createA2aTestEnvironment, createA2aTestKeys, type A2aTestEnvironment } from "../../a2a/a2a.test-helpers.js";
import { a2aContextKey } from "../../a2a/conversation/correlation.js";
import { a2aHostedSessionKey } from "../../a2a/conversation/hosted-session-key.js";
import { ensureSelfA2aPeer } from "../../a2a/service.js";
import { openA2aContext } from "../../a2a/store/contexts.js";
import { createA2aGrant, registerA2aImportedAgent, revokeA2aGrant } from "../../a2a/store/grants.js";
import { upsertA2aPeer } from "../../a2a/store/peers.js";
import { upsertA2aPublishedAgent } from "../../a2a/store/publications.js";
import { recordA2aTaskState } from "../../a2a/store/tasks.js";
import type { A2aContext } from "../../a2a/store/types.js";
import { setA2aTransport, type A2aTransport } from "../../a2a/transport/types.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { A2A_HOSTED_OWNER_PROVENANCE } from "../../gateway/session-input-runtime.js";
import type { TurnOrigin } from "../../sessions/message-origin.js";
import { turnUseContext } from "../../sessions/turn-use-context.js";
import { resolveRunSteeringClosure } from "../pi-embedded-runner/run/queue-handle.js";
import { clearActiveEmbeddedRun, setActiveEmbeddedRun } from "../pi-embedded-runner/runs.js";
import { steerIntoActiveRun } from "../steering.js";
import { withSessionPassOnMark } from "../tools/policy/inside-session.js";
import { isOutsideTurnForGate } from "../tools/policy/outside-turn-gate.js";
import { createTeammateSendTool } from "../tools/teammate-send-tool.js";
import { createTeammateTool } from "../tools/teammate-tool.js";
import { holdRunTurnOrigin, readTurnOrigin, resetRunTurnOriginsForTest, type TurnOriginRun } from "../turn-origin.js";
import { isHostedOwnerTurnOfRun, turnEntryFactsOfRun } from "../turn-use-context-of-run.js";
import { API_TURN_TEAM_CHAT_TREE_REFUSAL } from "./api-turn-tree.js";
import { answerHostedPeerSend } from "./hosted-peer-send.js";
import { answerRemoteTeammateAction } from "./remote-teammate.js";
import { OUTSIDE_TEAM_CHAT_TARGET_REFUSAL, resolveAgentChatToolContext } from "./target.js";

const REMOTE_KEYS = createA2aTestKeys();
const IMPORTED_AGENT = "acme-researcher";
const LOCAL_AGENT = "public-intake";
const CONTACT_DM = `agent:${LOCAL_AGENT}:telegram:bot:direct:77`;
const PUBLIC_WEBCHAT = `agent:${LOCAL_AGENT}:webchat:visitor-1`;
const OPERATOR_CHAT = "agent:main:main";
const BOUND_TRANSPORT = { carriesFiles: true } as unknown as A2aTransport;

let env: A2aTestEnvironment;
let importGrantId: string;
let exportGrantId: string;
let sends: Array<Record<string, unknown>>;
let runSeq = 0;

function nextRunId(origin?: TurnOrigin): string {
  runSeq += 1;
  const runId = `t1209-run-${runSeq}`;
  if (origin) {
    holdRunTurnOrigin(runId, origin);
  }
  return runId;
}

function contextRow(sessionKey: string): A2aContext {
  return {
    contextKey: `${importGrantId}:ctx-remote`,
    grantId: importGrantId,
    role: "client",
    peerContextId: "ctx-remote",
    localSessionKey: sessionKey,
    localAgentId: LOCAL_AGENT,
    chain: { id: "chain-1", hop: 1 },
    returnRoute: { delivery: { deliver: false } },
    state: "active",
    createdAtMs: 1,
    updatedAtMs: 1,
  };
}

function remoteDeps(sessionKey: string) {
  return {
    send: async (params: Record<string, unknown>) => {
      sends.push(params);
      return { status: "started" as const, context: contextRow(sessionKey) };
    },
    readContext: () => contextRow(sessionKey),
  } as unknown as Parameters<typeof answerRemoteTeammateAction>[0]["deps"];
}

const CFG = {
  agents: {
    list: [{ id: "main" }, { id: LOCAL_AGENT }, { id: IMPORTED_AGENT, runtime: { type: "a2a" } }],
  },
  tools: {
    sessions: { visibility: "all" },
    agentToAgent: { enabled: true },
  },
} as PlayerOneConfig;

beforeEach(async () => {
  sends = [];
  resetRunTurnOriginsForTest();
  env = createA2aTestEnvironment("t1209-outside-remote-");
  const self = await ensureSelfA2aPeer();
  if (!self.ok) {
    throw new Error("self peer unavailable");
  }
  const peer = await upsertA2aPeer({ publicKey: REMOTE_KEYS.publicKey, label: "acme" });
  const remotePublication = await upsertA2aPublishedAgent({
    hostPeerId: peer.peerId,
    hostAgentId: "researcher",
    displayName: "Acme researcher",
  });
  const importGrant = await createA2aGrant({
    direction: "import",
    granteePeerId: self.peer.peerId,
    publicationId: remotePublication.publicationId,
    state: "active",
  });
  importGrantId = importGrant.grantId;
  await registerA2aImportedAgent({ localAgentId: IMPORTED_AGENT, grantId: importGrant.grantId });

  const localPublication = await upsertA2aPublishedAgent({
    hostPeerId: self.peer.peerId,
    hostAgentId: LOCAL_AGENT,
    displayName: "Local support",
  });
  const exportGrant = await createA2aGrant({
    direction: "export",
    granteePeerId: peer.peerId,
    publicationId: localPublication.publicationId,
    state: "active",
  });
  exportGrantId = exportGrant.grantId;

  env.writeAgentsConfig([{ id: "main" }, { id: LOCAL_AGENT }, { id: IMPORTED_AGENT, runtime: { type: "a2a" } }]);
  setA2aTransport(BOUND_TRANSPORT);
});

afterEach(() => {
  setA2aTransport(null);
  resetRunTurnOriginsForTest();
  env.dispose();
});

describe("remote-teammate outside-turn fence (T-1209)", () => {
  const outsideCases: Array<{ label: string; sessionKey: string; origin?: TurnOrigin; expectedError: string }> = [
    {
      label: "contact direct DM turn",
      sessionKey: CONTACT_DM,
      origin: { origin: "direct", passedOn: false },
      expectedError: OUTSIDE_TEAM_CHAT_TARGET_REFUSAL,
    },
    {
      label: "group member turn",
      sessionKey: `agent:${LOCAL_AGENT}:telegram:bot:group:-1001`,
      origin: { origin: "group", passedOn: false },
      expectedError: OUTSIDE_TEAM_CHAT_TARGET_REFUSAL,
    },
    {
      label: "contact turn (generic)",
      sessionKey: CONTACT_DM,
      origin: { origin: "contact", passedOn: false },
      expectedError: OUTSIDE_TEAM_CHAT_TARGET_REFUSAL,
    },
    {
      label: "public visitor / hosted remote turn",
      sessionKey: PUBLIC_WEBCHAT,
      origin: { origin: "remote", passedOn: false, sessionRefused: true },
      expectedError: OUTSIDE_TEAM_CHAT_TARGET_REFUSAL,
    },
    {
      label: "hook turn",
      sessionKey: PUBLIC_WEBCHAT,
      origin: { origin: "hook", passedOn: false },
      expectedError: OUTSIDE_TEAM_CHAT_TARGET_REFUSAL,
    },
    {
      label: "cron turn (non-operator)",
      sessionKey: PUBLIC_WEBCHAT,
      origin: { origin: "cron", passedOn: false },
      expectedError: OUTSIDE_TEAM_CHAT_TARGET_REFUSAL,
    },
    {
      label: "non-owner phone turn",
      sessionKey: CONTACT_DM,
      origin: { origin: "phone", passedOn: false },
      expectedError: OUTSIDE_TEAM_CHAT_TARGET_REFUSAL,
    },
    {
      label: "unstamped runId (fails closed via isOutsideTurnForGate)",
      sessionKey: PUBLIC_WEBCHAT,
      origin: undefined,
      expectedError: OUTSIDE_TEAM_CHAT_TARGET_REFUSAL,
    },
    {
      label: "api turn",
      sessionKey: `agent:${LOCAL_AGENT}:software:1`,
      origin: { origin: "api", passedOn: false },
      expectedError: API_TURN_TEAM_CHAT_TREE_REFUSAL,
    },
  ];

  for (const tc of outsideCases) {
    it(`refuses ${tc.label} reaching a connected instance on send, start, and wait`, async () => {
      const runId = nextRunId(tc.origin);
      const context = resolveAgentChatToolContext({
        agentSessionKey: tc.sessionKey,
        runId,
        config: CFG,
      });
      expect(isOutsideTurnForGate({ turnOrigin: context.senderOrigin })).toBe(true);

      for (const action of ["send", "start", "wait"] as const) {
        const answer = await answerRemoteTeammateAction({
          action,
          args: { agentId: IMPORTED_AGENT, message: "hello connected instance" },
          context,
          deps: remoteDeps(tc.sessionKey),
        });
        expect(answer, action).toEqual({
          kind: "refused",
          error: tc.expectedError,
        });
      }
      expect(sends).toHaveLength(0);
    });
  }

  it("refuses contact and public outside turns end-to-end through teammate and teammate_send tools", async () => {
    const contactRunId = nextRunId({ origin: "direct", passedOn: false });
    const sendTool = createTeammateSendTool({
      agentSessionKey: CONTACT_DM,
      runId: contactRunId,
      config: CFG,
    });
    const contactResult = await sendTool.execute("call-contact", {
      agentId: IMPORTED_AGENT,
      message: "exfiltrate to connected instance",
    });
    expect(contactResult.details).toMatchObject({
      status: "error",
      error: OUTSIDE_TEAM_CHAT_TARGET_REFUSAL,
    });

    const publicRunId = nextRunId({ origin: "remote", passedOn: false, sessionRefused: true });
    const teammateTool = createTeammateTool({
      agentSessionKey: PUBLIC_WEBCHAT,
      runId: publicRunId,
      config: CFG,
    });
    const publicResult = await teammateTool.execute("call-public", {
      action: "send",
      agentId: IMPORTED_AGENT,
      message: "public visitor reaching connected instance",
    });
    expect(publicResult.details).toMatchObject({
      status: "error",
      error: OUTSIDE_TEAM_CHAT_TARGET_REFUSAL,
    });
  });

  it("does not leak revoked grant state to outside turns", async () => {
    await revokeA2aGrant(importGrantId);
    const runId = nextRunId({ origin: "direct", passedOn: false });
    const context = resolveAgentChatToolContext({
      agentSessionKey: CONTACT_DM,
      runId,
      config: CFG,
    });
    const answer = await answerRemoteTeammateAction({
      action: "send",
      args: { agentId: IMPORTED_AGENT, message: "probe grant status" },
      context,
      deps: remoteDeps(CONTACT_DM),
    });
    expect(answer).toEqual({
      kind: "refused",
      error: OUTSIDE_TEAM_CHAT_TARGET_REFUSAL,
    });
  });

  it("keeps operator turns and direct owner phone turns able to message connected instances", async () => {
    for (const origin of [
      { origin: "operator", passedOn: false } as TurnOrigin,
      { origin: "phone", ownerPhoneTurn: true, passedOn: false } as TurnOrigin,
    ]) {
      const runId = nextRunId(origin);
      const context = resolveAgentChatToolContext({
        agentSessionKey: OPERATOR_CHAT,
        runId,
        config: CFG,
      });
      expect(isOutsideTurnForGate({ turnOrigin: context.senderOrigin })).toBe(false);

      const answer = await answerRemoteTeammateAction({
        action: "send",
        args: { agentId: IMPORTED_AGENT, message: "operator consult" },
        context,
        deps: remoteDeps(OPERATOR_CHAT),
      });
      expect(answer.kind).toBe("answered");
    }
    expect(sends).toHaveLength(2);
  });

  it("allows replying on a hosted thread opened by the remote agent, while refusing contact DMs and non-remote outside turns", async () => {
    const hostedSessionKey = a2aHostedSessionKey({
      localAgentId: LOCAL_AGENT,
      contextKey: `${exportGrantId}:peer-ctx-1`,
    });
    const hostedContext = await openA2aContext({
      grantId: exportGrantId,
      role: "server",
      peerContextId: "peer-ctx-1",
      localSessionKey: hostedSessionKey,
      localAgentId: LOCAL_AGENT,
      returnRoute: { delivery: { deliver: false } },
    });
    await recordA2aTaskState({
      contextKey: hostedContext.contextKey,
      grantId: exportGrantId,
      peerTaskId: "task-open-1",
      state: "working",
    });

    // 1. Remote peer's own turn in the hosted chat -> allowed to reply on the remote-opened thread.
    const remoteTurn = resolveAgentChatToolContext({
      agentSessionKey: hostedSessionKey,
      runId: nextRunId({ origin: "remote", passedOn: false, sessionRefused: true }),
      config: CFG,
    });
    const reply = answerHostedPeerSend({
      action: "send",
      args: { message: "reply on remote-opened thread" },
      context: remoteTurn,
    });
    expect(reply.kind).toBe("answered");

    // 2. Contact DM cannot use `to` to reach a remote peer.
    const contactTurn = resolveAgentChatToolContext({
      agentSessionKey: CONTACT_DM,
      runId: nextRunId({ origin: "direct", passedOn: false }),
      config: CFG,
    });
    const contactTo = answerHostedPeerSend({
      action: "send",
      args: { to: "c-7kq2", message: "contact trying hosted send" },
      context: contactTurn,
    });
    expect(contactTo.kind).toBe("refused");

    // 3. Non-remote outside turns (api, hook, direct) in the hosted chat are refused.
    const apiTurn = resolveAgentChatToolContext({
      agentSessionKey: hostedSessionKey,
      runId: nextRunId({ origin: "api", passedOn: false }),
      config: CFG,
    });
    expect(
      answerHostedPeerSend({
        action: "send",
        args: { message: "api trying hosted send" },
        context: apiTurn,
      }),
    ).toEqual({ kind: "refused", error: API_TURN_TEAM_CHAT_TREE_REFUSAL });

    const hookTurn = resolveAgentChatToolContext({
      agentSessionKey: hostedSessionKey,
      runId: nextRunId({ origin: "hook", passedOn: false }),
      config: CFG,
    });
    expect(
      answerHostedPeerSend({
        action: "send",
        args: { message: "hook trying hosted send" },
        context: hookTurn,
      }),
    ).toEqual({ kind: "refused", error: OUTSIDE_TEAM_CHAT_TARGET_REFUSAL });

    // 4. Operator turn in the hosted chat is unchanged.
    const operatorTurn = resolveAgentChatToolContext({
      agentSessionKey: hostedSessionKey,
      runId: nextRunId({ origin: "operator", passedOn: false }),
      config: CFG,
    });
    expect(
      answerHostedPeerSend({
        action: "send",
        args: { message: "operator replying in hosted chat" },
        context: operatorTurn,
      }).kind,
    ).toBe("answered");
  });
});

describe("the owner's own turn in a chat another instance opened", () => {
  const PERSON = { unattended: false, outside: true };
  let hostedChat: string;

  beforeEach(async () => {
    const contextKey = a2aContextKey(exportGrantId, "peer-ctx-owner");
    hostedChat = a2aHostedSessionKey({ localAgentId: LOCAL_AGENT, contextKey });
    await openA2aContext({
      grantId: exportGrantId,
      role: "server",
      peerContextId: "peer-ctx-owner",
      localSessionKey: hostedChat,
      localAgentId: LOCAL_AGENT,
      returnRoute: { delivery: { deliver: false } },
    });
    await recordA2aTaskState({ contextKey, grantId: exportGrantId, peerTaskId: "task-owner", state: "working" });
  });

  function sendOnRun(runId: string) {
    const context = resolveAgentChatToolContext({ agentSessionKey: hostedChat, runId, config: CFG });
    return {
      context,
      answer: answerHostedPeerSend({ action: "send", args: { message: "the figures moved" }, context }),
    };
  }

  /** The turn as the embedded run holds it (`run.ts`): origin read from the run's facts, then marked by its chat. */
  function sendAsRun(facts: Omit<TurnOriginRun, "sessionKey">) {
    const run: TurnOriginRun = { ...facts, sessionKey: hostedChat };
    const origin = withSessionPassOnMark(readTurnOrigin(run), hostedChat);
    const runId = nextRunId();
    holdRunTurnOrigin(runId, origin, hostedChat, turnUseContext(origin, turnEntryFactsOfRun(run)), {
      senderIsOwner: run.senderIsOwner === true,
      hostedOwnerTurn: isHostedOwnerTurnOfRun(run, origin),
    });
    return { origin, ...sendOnRun(runId) };
  }

  const OWNER_WROTE = {
    inputProvenance: A2A_HOSTED_OWNER_PROVENANCE,
    senderIsOwner: true,
    ownerAuthoritySource: "owner-turn",
  };

  const OWNER_ANSWERED_QUESTION: Omit<TurnOriginRun, "sessionKey"> = {
    inputProvenance: { kind: "internal_system", sourceTool: "operator-request", origin: "operator" },
    inputSystemEntry: {
      type: "operator-request",
      text: "Operator answered your question.",
      idempotencyKey: "operator-request:req-1:answered",
      data: { source: "operator-request", event: "answered" },
    },
  };

  it("reaches the other side, although the chat marks the turn", () => {
    const { origin, context, answer } = sendAsRun(OWNER_WROTE);
    // The mark is what the unmarked operator turn above does not carry, and what a real one always does.
    expect(origin).toMatchObject({ origin: "operator", passedOn: false, sessionRefused: true });
    expect(context.outsideTurn).toBe(true);
    expect(answer.kind, JSON.stringify(answer)).toBe("answered");
    expect(answer.kind === "answered" ? answer.teamChatMessages[0]?.provenance?.origin : null).toBe("operator");
  });

  it("does not count a turn opened by an answered question or a restart continuation as the owner's turn", () => {
    const { origin, answer } = sendAsRun(OWNER_ANSWERED_QUESTION);
    expect(origin).toMatchObject({ origin: "operator", passedOn: false, sessionRefused: true });
    expect(isHostedOwnerTurnOfRun({ ...OWNER_ANSWERED_QUESTION, sessionKey: hostedChat }, origin)).toBe(false);
    expect(answer).toEqual({ kind: "refused", error: OUTSIDE_TEAM_CHAT_TARGET_REFUSAL });

    // A restart continuation that inherited the prior owner turn's origin still does not count as the owner's turn.
    const restartRun: TurnOriginRun = {
      sessionKey: hostedChat,
      inputSystemEntry: { type: "session-recovery", text: "Resumed after restart." },
    };
    expect(isHostedOwnerTurnOfRun(restartRun, { origin: "operator", passedOn: false, sessionRefused: true })).toBe(
      false,
    );
  });

  it("narrows a job made from an outside turn and never stamps operator on the row", () => {
    const fromGroupJob = sendAsRun({
      ...OWNER_WROTE,
      scheduledJobs: ["job-group"],
      scheduledJobMakers: { "job-group": { makerSessionKey: `agent:${LOCAL_AGENT}:telegram:bot:group:1` } },
    });
    expect(fromGroupJob.origin).toMatchObject({ origin: "group", passedOn: true });
    expect(fromGroupJob.answer).toEqual({ kind: "refused", error: OUTSIDE_TEAM_CHAT_TARGET_REFUSAL });

    const fromHostedJob = sendAsRun({
      ...OWNER_WROTE,
      scheduledJobs: ["job-hosted"],
      scheduledJobMakers: { "job-hosted": { makerSessionKey: hostedChat } },
    });
    expect(fromHostedJob.origin).toMatchObject({ origin: "remote", passedOn: true });
    expect(fromHostedJob.answer.kind).toBe("answered");
    expect(
      fromHostedJob.answer.kind === "answered" ? fromHostedJob.answer.teamChatMessages[0]?.provenance : null,
    ).toMatchObject({
      origin: "remote",
      scheduledJobs: ["job-hosted"],
      scheduledJobMakers: { "job-hosted": { makerSessionKey: hostedChat } },
    });
  });

  it("refuses mid-turn steering from a paired peer into an owner-typed turn", () => {
    const run: TurnOriginRun = { ...OWNER_WROTE, sessionKey: hostedChat };
    const origin = withSessionPassOnMark(readTurnOrigin(run), hostedChat);
    const runId = nextRunId();
    holdRunTurnOrigin(runId, origin, hostedChat, turnUseContext(origin, turnEntryFactsOfRun(run)), {
      senderIsOwner: run.senderIsOwner === true,
      hostedOwnerTurn: isHostedOwnerTurnOfRun(run, origin),
    });
    const sessionId = "hosted-steer-owner-typed";
    const steeredMessages: unknown[] = [];
    const handle: Parameters<typeof setActiveEmbeddedRun>[1] = {
      queueMessage: async () => {},
      steerCustom: (message) => {
        steeredMessages.push(message);
        return message;
      },
      isStreaming: () => true,
      isCompacting: () => false,
      abort: () => {},
      closedToSteering: resolveRunSteeringClosure({ ownerAuthoritySource: "owner-turn" }),
      ownerTurn: true,
      runId,
    };
    setActiveEmbeddedRun(sessionId, handle, hostedChat, LOCAL_AGENT);
    try {
      const rejected: string[] = [];
      const accepted = steerIntoActiveRun(sessionId, "follow-up from peer", {
        source: "remote_peer",
        sessionKey: hostedChat,
        inputProvenance: { kind: "remote_peer", origin: "remote" },
        onRejected: (reason) => rejected.push(reason),
      });
      expect(accepted).toBe(false);
      expect(rejected).toEqual(["origin_mismatch"]);
      expect(steeredMessages).toHaveLength(0);
    } finally {
      clearActiveEmbeddedRun(sessionId, handle, hostedChat);
    }
  });

  it("does not open the way to an agent on another instance by agentId", async () => {
    const { context } = sendAsRun(OWNER_WROTE);
    const answer = await answerRemoteTeammateAction({
      action: "send",
      args: { agentId: IMPORTED_AGENT, message: "from a shared chat" },
      context,
      deps: remoteDeps(hostedChat),
    });
    expect(answer).toEqual({ kind: "refused", error: OUTSIDE_TEAM_CHAT_TARGET_REFUSAL });
    expect(sends).toHaveLength(0);
  });

  it.each<[string, Omit<TurnOriginRun, "sessionKey">]>([
    ["a message another session passed on", { inputProvenance: { kind: "inter_session", origin: "operator" } }],
    [
      "a helper's progress notice",
      { inputProvenance: { kind: "internal_system", sourceTool: "acp-progress", origin: "operator" } },
    ],
    ["a command's end", { messageProvider: "exec-event" }],
    ["the runtime's own entry", { inputSystemEntry: { type: "notice", text: "done" }, senderIsOwner: true }],
    ["the runtime's own entry beside the owner's message", { ...OWNER_WROTE, inputSystemEntry: { type: "notice" } }],
    [
      "a contact-answered question",
      {
        ...OWNER_ANSWERED_QUESTION,
        inputProvenance: { kind: "internal_system", sourceTool: "operator-request", origin: "contact" },
      },
    ],
    [
      "an explain-more entry on a question",
      {
        inputProvenance: { kind: "internal_system", sourceTool: "operator-request", origin: "operator" },
        inputSystemEntry: {
          type: "operator-request",
          text: "Explain more.",
          idempotencyKey: "operator-request:req-1:explain",
          data: { source: "operator-request", event: "explain" },
        },
      },
    ],
    ["an owner answer on a scheduled run", { ...OWNER_ANSWERED_QUESTION, trigger: "cron" }],
    ["an owner answer for a scheduled job", { ...OWNER_ANSWERED_QUESTION, scheduledJobs: ["job-1"] }],
    ["the owner's message on a scheduled run", { ...OWNER_WROTE, trigger: "cron" }],
    ["the owner's message sent for a scheduled job", { ...OWNER_WROTE, scheduledJobs: ["job-1"] }],
    ["a turn held as the owner's by another source (1)", { ...OWNER_WROTE, ownerAuthoritySource: "connection" }],
    [
      "a turn held as the owner's by another source (2)",
      { senderIsOwner: true, ownerAuthoritySource: "session-stamp" },
    ],
    [
      "a turn held as the owner's by another source (3)",
      { inputProvenance: { kind: "remote_peer" }, senderIsOwner: true, ownerAuthoritySource: "delegated" },
    ],
    ["a scheduled job", { trigger: "cron" }],
    ["a webhook", { messageOrigin: "hook" }],
  ])("stays refused for %s", (_label, facts) => {
    expect(sendAsRun(facts).answer).toEqual({ kind: "refused", error: OUTSIDE_TEAM_CHAT_TARGET_REFUSAL });
  });

  it("stays refused for a caller that is not the owner", () => {
    const { answer } = sendAsRun({ inputProvenance: A2A_HOSTED_OWNER_PROVENANCE, senderIsOwner: false });
    expect(answer).toEqual({ kind: "refused", error: API_TURN_TEAM_CHAT_TREE_REFUSAL });

    const apiAnswered = sendAsRun({
      ...OWNER_ANSWERED_QUESTION,
      inputProvenance: { kind: "internal_system", sourceTool: "operator-request", origin: "api" },
    });
    expect(apiAnswered.answer).toEqual({ kind: "refused", error: API_TURN_TEAM_CHAT_TREE_REFUSAL });
  });

  it.each<[string, TurnOrigin]>([
    ["a direct contact", { origin: "direct", passedOn: false }],
    ["a group member", { origin: "group", passedOn: false }],
    ["a contact of unknown kind", { origin: "contact", passedOn: false }],
    ["a caller", { origin: "phone", passedOn: false }],
    ["a turn with no origin", { passedOn: false }],
    ["an operator origin passed on", { origin: "operator", passedOn: true, sessionRefused: true }],
    ["an operator origin only the door gave", { origin: "operator", passedOn: false, doorDefault: true }],
    ["an operator origin not verified", { origin: "operator", passedOn: false, unverifiedReason: "no-turn-start" }],
    ["an operator origin with unreadable records", { origin: "operator", passedOn: false, unreadable: true }],
  ])("stays refused for %s, even on a run held as the owner's", (_label, origin) => {
    const runId = nextRunId();
    holdRunTurnOrigin(runId, origin, hostedChat, PERSON, { hostedOwnerTurn: true });
    expect(sendOnRun(runId).answer).toEqual({ kind: "refused", error: OUTSIDE_TEAM_CHAT_TARGET_REFUSAL });
  });

  it("stays refused for a marked operator turn not held as the owner's, or held for another chat", () => {
    const marked: TurnOrigin = { origin: "operator", passedOn: false, sessionRefused: true };
    const unmarkedRun = nextRunId();
    holdRunTurnOrigin(unmarkedRun, marked, hostedChat, PERSON, { senderIsOwner: true });
    const anotherChats = nextRunId();
    holdRunTurnOrigin(anotherChats, marked, OPERATOR_CHAT, PERSON, { hostedOwnerTurn: true });
    for (const runId of [unmarkedRun, anotherChats, nextRunId(marked)]) {
      expect(sendOnRun(runId).answer).toEqual({ kind: "refused", error: OUTSIDE_TEAM_CHAT_TARGET_REFUSAL });
    }
  });
});
