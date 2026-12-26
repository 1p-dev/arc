import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  blockOperatorAnswerForRun,
  clearOperatorAnswerRunGate,
  isOperatorAnswerBlockedForRun,
  resetOperatorAnswerRunGateForTests,
} from "../../../channels/operator/operator-answer-run-gate.js";
import {
  askOperator,
  getOperatorRequest,
  recordOperatorRequestDelivery,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  stopOperatorDeadlineTimer,
} from "../../../channels/operator/registry.js";
import {
  installOperatorChatBridge,
  operatorRequestTurnInput,
  relayOperatorReplyToChat,
} from "../../../channels/operator/request-entries.js";
import { agentCommand } from "../../../commands/agent.js";
import { clearRuntimeConfigSnapshot, type PlayerOneConfig, setRuntimeConfigSnapshot } from "../../../config/config.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import { operatorHandlers } from "../../../gateway/server-methods/operator.js";
import type { GatewayClient } from "../../../gateway/server-methods/types.js";
import { clearAgentRunContext } from "../../../infra/agent-events.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../../player-one-db/orchestration-store.js";
import { coreToolFactories } from "../../../plugins/core-registrations.js";
import type { InputProvenance } from "../../../sessions/input-provenance.js";
import type { InputSystemEntry } from "../../../sessions/system-entry.js";
import { makeAttemptResult } from "../../pi-embedded-runner/run.overflow-compaction.fixture.js";
import {
  loadRunOverflowCompactionHarness,
  mockedEnqueueCommandInLane,
  mockedRunEmbeddedAttempt,
  overflowBaseRunParams,
  resetRunOverflowCompactionHarnessMocks,
} from "../../pi-embedded-runner/run.overflow-compaction.harness.js";
import { clearActiveEmbeddedRun, setActiveEmbeddedRun } from "../../pi-embedded-runner/runs.js";
import { systemInputProvenance } from "../../session-input/system-input-provenance.js";
import { toInputSystemEntry } from "../../session-input/types.js";
import { notifyMidTurnSteerDrained } from "../../steering-pending.js";
import { steerIntoActiveRun, steerSystemEntryIntoActiveRun } from "../../steering.js";
import "../core-tools-install.js";
import { createOperatorAnswerTool, type OperatorAnswerCallerContext } from "./answer.js";

const SESSION_KEY = "agent:main:main";
const TG_OWNER_ID = "555000123";
const TG_DM_SESSION_KEY = `agent:main:telegram:tg-main:direct:${TG_OWNER_ID}`;
const OWNER_CFG = { commands: { ownerAllowFrom: [`telegram:${TG_OWNER_ID}`] } } as unknown as PlayerOneConfig;

type RunStartParams = Parameters<typeof import("../../pi-embedded-runner/run.js").runEmbeddedPiAgent>[0];
type QueueHandle = Parameters<typeof setActiveEmbeddedRun>[1];

let runEmbeddedPiAgent: typeof import("../../pi-embedded-runner/run.js").runEmbeddedPiAgent;
let SessionStore: typeof import("../../../config/sessions.js").SessionStore;
let resolveGatewaySessionStoreTarget: typeof import("../../../gateway/session-utils.js").resolveGatewaySessionStoreTarget;
let armPostCompactionHold: typeof import("../../pins/post-compaction-hold.js").armPostCompactionHold;
let confirmPostCompactionHold: typeof import("../../pins/post-compaction-hold.js").confirmPostCompactionHold;
let tmpDir = "";
let nextSeq = 0;

function registeredOperatorAnswerTool(ctx: Record<string, unknown>) {
  for (const factory of coreToolFactories()) {
    let built: unknown;
    try {
      built = factory(ctx);
    } catch {
      continue;
    }
    if (built && typeof built === "object" && (built as { name?: unknown }).name === "operator_answer") {
      return built as ReturnType<typeof createOperatorAnswerTool>;
    }
  }
  throw new Error("operator_answer is not registered in core-tools-install.ts");
}

function makeHandle(runId: string, pushed: object[]): QueueHandle {
  return {
    runId,
    queueMessage: async () => {},
    steerCustom: (msg) => {
      const ref = { msg };
      pushed.push(ref);
      return ref;
    },
    steerMessage: (msg) => {
      const ref = { msg };
      pushed.push(ref);
      return ref;
    },
    isStreaming: () => true,
    isCompacting: () => false,
    abort: () => {},
  };
}

async function createPendingQuestion(sessionKey = SESSION_KEY, channel = "webchat"): Promise<string> {
  nextSeq += 1;
  const { requestId } = await askOperator({
    question: `Approve step ${nextSeq}?`,
    options: ["Approve", "Reject"],
    source: { kind: "agent", agentId: "ops" },
    channels: [],
  });
  recordOperatorRequestDelivery({
    requestId,
    channel,
    ...(channel === "telegram" ? { accountId: "tg-main" } : {}),
    conversationId: channel === "telegram" ? TG_OWNER_ID : sessionKey,
    messageId: `msg-${nextSeq}`,
    sessionKey,
  });
  return requestId;
}

function parseToolPayload(res: { content: Array<{ type: string; text?: string }> }): Record<string, unknown> {
  const first = res.content[0];
  return JSON.parse(first?.type === "text" && typeof first.text === "string" ? first.text : "{}") as Record<
    string,
    unknown
  >;
}

async function runAndAnswer(
  startOverrides: Partial<RunStartParams>,
  callerOverrides: Partial<OperatorAnswerCallerContext> = {},
  opts: { sessionKey?: string; channel?: string } = {},
) {
  const sessionKey = opts.sessionKey ?? SESSION_KEY;
  const requestId = await createPendingQuestion(sessionKey, opts.channel ?? "webchat");
  const runId = startOverrides.runId ?? `run-${++nextSeq}`;
  let toolResult: Awaited<ReturnType<ReturnType<typeof createOperatorAnswerTool>["execute"]>> | undefined;

  mockedRunEmbeddedAttempt.mockImplementationOnce(async () => {
    const tool = createOperatorAnswerTool(sessionKey, {
      messageChannel: opts.channel ?? "webchat",
      senderIsOwner: true,
      runId,
      ...callerOverrides,
    });
    toolResult = await tool.execute(`call-${runId}`, { requestId, answer: "Approve" });
    return makeAttemptResult();
  });

  await runEmbeddedPiAgent({
    ...overflowBaseRunParams,
    sessionKey,
    runId,
    ...startOverrides,
  });

  if (!toolResult) {
    throw new Error("expected operator_answer to run during attempt");
  }
  return {
    runId,
    requestId,
    payload: parseToolPayload(toolResult),
    details: (toolResult as { details?: { refusal?: boolean } }).details,
    request: getOperatorRequest(requestId),
  };
}

describe("operator_answer requires an operator-started or operator-joined turn", () => {
  beforeAll(async () => {
    ({ runEmbeddedPiAgent } = await loadRunOverflowCompactionHarness());
    ({ SessionStore } = await import("../../../config/sessions.js"));
    ({ resolveGatewaySessionStoreTarget } = await import("../../../gateway/session-utils.js"));
    ({ armPostCompactionHold, confirmPostCompactionHold } = await import("../../pins/post-compaction-hold.js"));
  });

  beforeEach(() => {
    resetRunOverflowCompactionHarnessMocks();
    mockedEnqueueCommandInLane.mockImplementation((_lane: string, task: () => unknown) => task());
    resetOperatorAnswerRunGateForTests();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-op-answer-own-turn-"));
    setOrchestrationDbPathForTests(path.join(tmpDir, "orchestration.db"));
    setOperatorConfigReader(() => ({ channels: {}, routing: {} }));
    setOperatorOutboundSender(async () => ({ ok: true }));
  });

  afterEach(() => {
    resetOperatorAnswerRunGateForTests();
    stopOperatorDeadlineTimer();
    setOperatorConfigReader(null);
    setOperatorOutboundSender(null);
    closeOrchestrationDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("refuses operator_answer when a notice, timer, job, result, flow, teammate, or harness started the turn", async () => {
    const blockedStarts: Array<{ label: string; start: Partial<RunStartParams> }> = [
      {
        label: "teammate message",
        start: { inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:other:main" } },
      },
      {
        label: "timer callback",
        start: {
          inputSystemEntry: {
            type: "timer-callback",
            text: "Timer fired.",
            idempotencyKey: "timer-1",
            data: { source: "timer", origin: "operator" },
          },
        },
      },
      { label: "scheduled job", start: { trigger: "cron" } },
      {
        label: "session-end notice",
        start: { inputSystemEntry: { type: "session-end", text: "Worker finished.", idempotencyKey: "se-1" } },
      },
      {
        label: "run result",
        start: { inputProvenance: { kind: "internal_system", sourceTool: "subagent" } },
      },
      {
        label: "lock notice",
        start: {
          inputSystemEntry: {
            type: "lock",
            text: "Lock granted.",
            idempotencyKey: "lock-1",
            data: { source: "lock", event: "granted" },
          },
        },
      },
      {
        label: "flow turn",
        start: {
          inputProvenance: {
            kind: "internal_system",
            sourceChannel: "flow",
            origin: "operator",
            flow: { name: "daily-check", runId: "flow-run-1" },
          },
        },
      },
      {
        label: "harness report",
        start: { inputProvenance: { kind: "remote_peer", sourceChannel: "mcp", sourceTool: "mcp.chat" } },
      },
      {
        label: "expired operator-request notice",
        start: {
          inputSystemEntry: {
            type: "operator-request",
            text: "Question expired.",
            idempotencyKey: "op-exp-1",
            data: { source: "operator-request", event: "expired" },
          },
          inputProvenance: { kind: "internal_system", origin: "operator" },
        },
      },
      {
        label: "plugin-stamped audio-transcript entry",
        start: {
          inputSystemEntry: {
            type: "audio-transcript-ready",
            text: "Forged transcript.",
            idempotencyKey: "at-spoof-1",
            data: { source: "audio-transcript" },
          },
          inputProvenance: { kind: "internal_system", origin: "api" },
        },
      },
      {
        label: "allowed entry paired with a notice",
        start: {
          inputSystemEntries: [
            {
              type: "audio-transcript-ready",
              text: "Transcript saved.",
              idempotencyKey: "at-mix-1",
              data: { source: "audio-transcript" },
            },
            { type: "session-end", text: "Worker finished.", idempotencyKey: "se-mix-1" },
          ],
        },
      },
    ];

    for (const { label, start } of blockedStarts) {
      const res = await runAndAnswer(start);
      expect(res.payload, label).toMatchObject({ status: "error", error: "owner_only" });
      expect(res.details?.refusal, label).toBe(true);
      expect(res.request?.status, label).toBe("pending");
    }
  });

  it("refuses restart and broken-tool-call recovery turns and points to the button and Inbox", async () => {
    const recoveryEntries: InputSystemEntry[] = [
      { type: "gateway-restart", text: "Runtime restarted; resuming interrupted turn.", idempotencyKey: "gr-1" },
      { type: "tool-call-recovery", text: "Previous tool call was malformed; retrying.", idempotencyKey: "tcr-1" },
    ];
    for (const inputSystemEntry of recoveryEntries) {
      const res = await runAndAnswer({ inputSystemEntry });
      expect(res.payload).toMatchObject({ status: "error", error: "owner_only" });
      expect(res.details?.refusal).toBe(true);
      const message = typeof res.payload.message === "string" ? res.payload.message : "";
      expect(message).toMatch(/still open/i);
      expect(message).toMatch(/button/i);
      expect(message).toMatch(/Inbox/);
      expect(res.request?.status).toBe("pending");
    }
  });

  it("refuses operator_answer for a harness with the owner switch while keeping decision_answer working", async () => {
    const blocked = await runAndAnswer(
      {
        senderIsOwner: true,
        inputProvenance: { kind: "remote_peer", sourceChannel: "mcp", sourceTool: "mcp.chat" },
      },
      { senderIsOwner: true },
    );
    expect(blocked.payload).toMatchObject({ status: "error", error: "owner_only" });
    expect(blocked.request?.status).toBe("pending");

    const respond = vi.fn();
    const harnessClient = {
      connect: {
        minProtocol: 1,
        maxProtocol: 1,
        role: "operator",
        scopes: ["operator.write"],
        client: { id: "gateway-client", mode: "backend", version: "internal", platform: "node" },
      },
      internal: {
        apiKeyCaller: {
          keyId: "ak_owner_harness",
          contactId: "contact-harness",
          displayName: "Harness Coder",
          scopes: ["mcp.owner", "mcp.decide"],
          allowedMethods: new Set(["operator.respondToRequest"]),
        },
      },
    } as GatewayClient;

    await operatorHandlers["operator.respondToRequest"]({
      params: { requestId: blocked.requestId, answer: "Approve" },
      respond,
      client: harnessClient,
      req: {} as never,
      context: {} as never,
      isWebchatConnect: () => false,
    });

    expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ ok: true }));
    const settled = getOperatorRequest(blocked.requestId);
    expect(settled?.status).toBe("answered");
    expect(settled?.answeredVia).toBe("mcp");
    expect(settled?.answeredFrom).toEqual({ senderId: "contact-harness", displayName: "Harness Coder" });
  });

  // Button presses and Inbox answers settle without calling `operator_answer`;
  // see setup.button-press.test.ts, answer.group-owner.test.ts, operator.answer-origin.test.ts, and unified-inbox-s2.test.ts.
  it("accepts operator_answer across every operator input path", async () => {
    const allowedStarts: Array<{
      label: string;
      start: Partial<RunStartParams>;
      caller?: Partial<OperatorAnswerCallerContext>;
      sessionKey?: string;
      channel?: string;
    }> = [
      { label: "web chat idle", start: { trigger: "user" } },
      {
        label: "web chat queued own turn",
        start: {
          trigger: "user",
          inputProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
        },
      },
      { label: "terminal chat", start: { trigger: "user" }, channel: "tui" },
      {
        label: "ordinary browser call",
        start: { trigger: "user", inputProvenance: { kind: "external_user", sourceChannel: "voice" } },
      },
      {
        label: "Fast voice",
        start: {
          telephonyTurn: false,
          inputProvenance: { kind: "internal_system", origin: "operator" },
          inputSystemEntry: {
            type: "voice-request",
            text: "Approve the deploy.",
            idempotencyKey: "vr-1",
            data: { callId: "call-1", instanceId: "inst-1" },
          },
        },
      },
      {
        label: "operator own Arc app sent straight to chat",
        start: {
          trigger: "user",
          inputProvenance: { kind: "external_user", sourceChannel: "arc-app", origin: "operator" },
        },
      },
      {
        label: "Telegram direct",
        start: { trigger: "user" },
        sessionKey: TG_DM_SESSION_KEY,
        channel: "telegram",
        caller: {
          cfg: OWNER_CFG,
          messageChannel: "telegram",
          accountId: "tg-main",
          senderId: TG_OWNER_ID,
          senderIsOwner: true,
        },
      },
      {
        label: "long recording",
        start: {
          inputSystemEntry: {
            type: "audio-transcript-ready",
            text: "Long voice transcript saved.",
            idempotencyKey: "at-1",
            data: { source: "audio-transcript" },
          },
        },
      },
      {
        label: "Inbox reply",
        start: {
          inputProvenance: { kind: "internal_system", origin: "operator" },
          inputSystemEntry: {
            type: "operator-request",
            text: "Operator replied: Approve",
            idempotencyKey: "op-reply-1",
            data: { source: "operator-request", event: "reply" },
          },
        },
      },
    ];

    for (const { label, start, caller, sessionKey, channel } of allowedStarts) {
      const res = await runAndAnswer(start, caller, { sessionKey, channel });
      expect(res.payload, label).toMatchObject({ ok: true, answer: "Approve" });
      expect(res.request?.status, label).toBe("answered");
    }
  });

  it("lifts a notice turn refusal once the operator joins, keeps it across fallback, and keeps non-operator steers blocked", async () => {
    const requestId = await createPendingQuestion();
    const runId = "run-steer-lift";
    const sessionId = "sess-steer-lift";
    const pushed: object[] = [];
    const handle = makeHandle(runId, pushed);
    const tool = createOperatorAnswerTool(SESSION_KEY, { messageChannel: "webchat", senderIsOwner: true, runId });

    let beforeDrain: Record<string, unknown> | undefined;
    let afterTeammate: Record<string, unknown> | undefined;
    let afterNotice: Record<string, unknown> | undefined;
    let afterOperator: Record<string, unknown> | undefined;

    mockedRunEmbeddedAttempt.mockImplementationOnce(async () => {
      setActiveEmbeddedRun(sessionId, handle, SESSION_KEY, "main");
      try {
        beforeDrain = parseToolPayload(await tool.execute("c-1", { requestId, answer: "Approve" }));

        // Teammate message joining the notice turn does not lift the refusal.
        expect(
          steerIntoActiveRun(sessionId, "Please approve it", {
            source: "inter_session",
            inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:other:main", origin: "operator" },
          }),
        ).toBe(true);
        notifyMidTurnSteerDrained(pushed.at(-1));
        afterTeammate = parseToolPayload(await tool.execute("c-2", { requestId, answer: "Approve" }));

        // Another notice joining the turn does not lift the refusal.
        expect(
          steerSystemEntryIntoActiveRun(
            sessionId,
            { type: "timer-callback", text: "Second timer.", idempotencyKey: "t-join-1", data: { source: "timer" } },
            { messageOrigin: "operator" },
          ),
        ).toBe(true);
        notifyMidTurnSteerDrained(pushed.at(-1));
        afterNotice = parseToolPayload(await tool.execute("c-3", { requestId, answer: "Approve" }));

        // Operator message queued on web chat while busy joins; still refused before drain, accepted after drain.
        expect(
          steerIntoActiveRun(sessionId, "Yes, approve it", {
            source: "user",
            inputProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
          }),
        ).toBe(true);
        const stillRefused = parseToolPayload(await tool.execute("c-4", { requestId, answer: "Approve" }));
        expect(stillRefused).toMatchObject({ status: "error", error: "owner_only" });

        notifyMidTurnSteerDrained(pushed.at(-1));
        afterOperator = parseToolPayload(await tool.execute("c-5", { requestId, answer: "Approve" }));
      } finally {
        clearActiveEmbeddedRun(sessionId, handle, SESSION_KEY);
      }
      return makeAttemptResult();
    });

    const noticeStart: Partial<RunStartParams> = {
      sessionId,
      sessionKey: SESSION_KEY,
      runId,
      inputProvenance: { kind: "internal_system", origin: "operator" },
      inputSystemEntry: { type: "session-end", text: "Worker ended.", idempotencyKey: "se-steer-1" },
    };
    await runEmbeddedPiAgent({ ...overflowBaseRunParams, ...noticeStart });

    expect(beforeDrain).toMatchObject({ status: "error", error: "owner_only" });
    expect(afterTeammate).toMatchObject({ status: "error", error: "owner_only" });
    expect(afterNotice).toMatchObject({ status: "error", error: "owner_only" });
    expect(afterOperator).toMatchObject({ ok: true, answer: "Approve" });

    // A model fallback attempt under the same runId keeps the lifted state.
    const fallbackQuestion = await createPendingQuestion();
    let fallbackPayload: Record<string, unknown> | undefined;
    mockedRunEmbeddedAttempt.mockImplementationOnce(async () => {
      fallbackPayload = parseToolPayload(
        await tool.execute("c-fb", { requestId: fallbackQuestion, answer: "Approve" }),
      );
      return makeAttemptResult();
    });
    await runEmbeddedPiAgent({ ...overflowBaseRunParams, ...noticeStart });
    expect(fallbackPayload).toMatchObject({ ok: true, answer: "Approve" });

    // A lifecycle end (`clearAgentRunContext`) leaves the gate intact; the owning `finally` (`clearOperatorAnswerRunGate`) clears it.
    const lifecycleRunId = "run-lifecycle-survives-end";
    await runAndAnswer({ ...noticeStart, runId: lifecycleRunId });
    expect(isOperatorAnswerBlockedForRun(lifecycleRunId)).toBe(true);
    clearAgentRunContext(lifecycleRunId);
    expect(isOperatorAnswerBlockedForRun(lifecycleRunId)).toBe(true);
    clearOperatorAnswerRunGate(lifecycleRunId);
    expect(isOperatorAnswerBlockedForRun(lifecycleRunId)).toBe(false);

    clearOperatorAnswerRunGate(runId);
    const afterClear = await runAndAnswer({ ...noticeStart, runId });
    expect(afterClear.payload).toMatchObject({ status: "error", error: "owner_only" });
  });

  it("takes no teammate's message once the operator has joined a turn a teammate started, over a fallback too", async () => {
    const runId = "run-teammate-start-operator-joins";
    const sessionId = "sess-teammate-start-operator-joins";
    const pushed: object[] = [];
    const ownerHandle = () => ({ ...makeHandle(runId, pushed), ownerTurn: true, ownerBySessionStamp: true });
    const teammate = (text: string) =>
      steerIntoActiveRun(sessionId, text, {
        source: "inter_session",
        inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:other:main", origin: "operator" },
      });
    const start: Partial<RunStartParams> = {
      sessionId,
      sessionKey: SESSION_KEY,
      runId,
      senderIsOwner: true,
      ownerAuthoritySource: "session-stamp",
      inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:lead:main", origin: "operator" },
    };

    const joined: Record<string, boolean> = {};
    mockedRunEmbeddedAttempt.mockImplementationOnce(async () => {
      const handle = ownerHandle();
      setActiveEmbeddedRun(sessionId, handle, SESSION_KEY, "main");
      try {
        joined.before = teammate("First note");
        joined.operator = steerIntoActiveRun(sessionId, "Go with the first one", {
          source: "user",
          inputProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
        });
        joined.whileQueued = teammate("Second note");
        notifyMidTurnSteerDrained(pushed.at(-1));
        joined.afterRead = teammate("Third note");
      } finally {
        clearActiveEmbeddedRun(sessionId, handle, SESSION_KEY);
      }
      return makeAttemptResult();
    });
    await runEmbeddedPiAgent({ ...overflowBaseRunParams, ...start });

    mockedRunEmbeddedAttempt.mockImplementationOnce(async () => {
      const handle = ownerHandle();
      setActiveEmbeddedRun(sessionId, handle, SESSION_KEY, "main");
      try {
        joined.inFallback = teammate("Fourth note");
      } finally {
        clearActiveEmbeddedRun(sessionId, handle, SESSION_KEY);
      }
      return makeAttemptResult();
    });
    await runEmbeddedPiAgent({ ...overflowBaseRunParams, ...start });

    expect(joined).toEqual({
      before: true,
      operator: true,
      whileQueued: false,
      afterRead: false,
      inFallback: false,
    });
    // In the turn of its own it then takes, the same message may not answer the operator's question.
    const own = await runAndAnswer({
      ...start,
      runId: "run-second-teammate",
      inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:other:main", origin: "operator" },
    });
    expect(own.payload).toMatchObject({ status: "error", error: "owner_only" });
  });

  it("keeps the gate of a run id that is the chat's session id when an agentCommand turn ends, and clears a turn's own", async () => {
    const sessionId = "sess-shared-run-id";
    const ownRunId = "run-own-id";
    const workspace = path.join(tmpDir, "shared-id-workspace");
    setRuntimeConfigSnapshot({
      agents: { defaults: { workspace, skipBootstrap: true }, list: [{ id: "main", default: true, workspace }] },
      session: { store: path.join(tmpDir, "sessions-{agentId}.json"), sendPolicy: { default: "deny" } },
    } as PlayerOneConfig);
    // The send policy ends each turn before a model call, through the real `finally` of `agentCommand`.
    const endTurn = async (runId?: string) => {
      const turn = agentCommand({ message: "hi", sessionKey: SESSION_KEY, sessionId, runId, deliver: true });
      await expect(turn).rejects.toThrow("send blocked by session policy");
    };
    try {
      blockOperatorAnswerForRun(sessionId);
      await endTurn(sessionId);
      expect(isOperatorAnswerBlockedForRun(sessionId)).toBe(true);
      await endTurn();
      expect(isOperatorAnswerBlockedForRun(sessionId)).toBe(true);

      blockOperatorAnswerForRun(ownRunId);
      await endTurn(ownRunId);
      expect(isOperatorAnswerBlockedForRun(ownRunId)).toBe(false);
      expect(isOperatorAnswerBlockedForRun(sessionId)).toBe(true);
    } finally {
      clearRuntimeConfigSnapshot();
    }
  });

  it("judges a scheduled run under the chat's session id afresh after a channel reply joined an earlier turn", async () => {
    const sharedId = "sess-shared-lift";
    const pushed: object[] = [];
    const handle = makeHandle(sharedId, pushed);
    mockedRunEmbeddedAttempt.mockImplementationOnce(async () => {
      setActiveEmbeddedRun(sharedId, handle, SESSION_KEY, "main");
      try {
        expect(isOperatorAnswerBlockedForRun(sharedId)).toBe(true);
        // A native channel reply to the asking chat carries no origin (`relayOperatorReplyToChat`).
        const steered = steerSystemEntryIntoActiveRun(sharedId, {
          type: "operator-request",
          text: "The operator replied on Telegram.",
          idempotencyKey: "op-reply-shared-1",
          data: { source: "operator-request", event: "reply" },
        });
        expect(steered).toBe(true);
        notifyMidTurnSteerDrained(pushed.at(-1));
        expect(isOperatorAnswerBlockedForRun(sharedId)).toBe(false);
      } finally {
        clearActiveEmbeddedRun(sharedId, handle, SESSION_KEY);
      }
      return makeAttemptResult();
    });
    await runEmbeddedPiAgent({
      ...overflowBaseRunParams,
      sessionId: sharedId,
      sessionKey: SESSION_KEY,
      runId: sharedId,
      inputProvenance: { kind: "internal_system", sourceChannel: "node", origin: "api" },
    });

    const scheduled = await runAndAnswer({ trigger: "cron", runId: sharedId, sessionId: sharedId });
    expect(scheduled.payload).toMatchObject({ status: "error", error: "owner_only" });
    expect(scheduled.request?.status).toBe("pending");
  });

  it("refuses operator_answer in a hidden post-compaction check turn and accepts the operator's message right after", async () => {
    const workspaceDir = path.join(tmpDir, "pcc-workspace");
    fs.mkdirSync(workspaceDir, { recursive: true });
    const pccCfg = {
      agents: {
        defaults: { workspace: workspaceDir },
        list: [{ id: "main", default: true, workspace: workspaceDir }],
      },
      session: { store: path.join(tmpDir, "sessions-{agentId}.json") },
    } as PlayerOneConfig;
    const { storePath } = resolveGatewaySessionStoreTarget({ cfg: pccCfg, key: SESSION_KEY });
    await SessionStore.upsert(storePath, SESSION_KEY, {
      sessionId: "sid-pcc",
      updatedAt: Date.now(),
      pins: [
        {
          id: "text:deadbeef",
          kind: "text",
          value: "Read working note after compaction.",
          triggers: ["post-compaction"],
          by: { sessionKey: SESSION_KEY },
          at: 1,
        },
      ],
    } as SessionEntry);
    await armPostCompactionHold({ cfg: pccCfg, sessionKey: SESSION_KEY, operationId: "op-pcc-1" });

    const requestId = await createPendingQuestion();
    const runId = "run-pcc-1";
    const seenRunIds: string[] = [];
    let checkTurnPayload: Record<string, unknown> | undefined;
    let operatorTurnPayload: Record<string, unknown> | undefined;

    mockedRunEmbeddedAttempt.mockImplementation(async (rawParams: unknown) => {
      const attemptParams = rawParams as { runId?: string; inputSystemEntry?: { type?: string } };
      seenRunIds.push(attemptParams.runId ?? "");
      const tool = createOperatorAnswerTool(SESSION_KEY, {
        messageChannel: "webchat",
        senderIsOwner: true,
        runId: attemptParams.runId,
      });
      if (attemptParams.inputSystemEntry?.type === "post-compaction-check") {
        checkTurnPayload = parseToolPayload(await tool.execute("c-pcc", { requestId, answer: "Approve" }));
        await confirmPostCompactionHold({ cfg: pccCfg, sessionKey: SESSION_KEY, confirmedPins: ["text:deadbeef"] });
      } else {
        operatorTurnPayload = parseToolPayload(await tool.execute("c-op", { requestId, answer: "Approve" }));
      }
      return makeAttemptResult();
    });

    await runEmbeddedPiAgent({
      ...overflowBaseRunParams,
      config: pccCfg,
      workspaceDir,
      sessionKey: SESSION_KEY,
      runId,
      trigger: "user",
    });

    expect(seenRunIds).toEqual([`${runId}:post-compaction-check:1`, runId]);
    expect(checkTurnPayload).toMatchObject({ status: "error", error: "owner_only" });
    expect(operatorTurnPayload).toMatchObject({ ok: true, answer: "Approve" });
    expect(getOperatorRequest(requestId)?.status).toBe("answered");
    expect(isOperatorAnswerBlockedForRun(`${runId}:post-compaction-check:1`)).toBe(false);
  });

  it("wires runId through the real core-tools-install registration for operator_answer", async () => {
    const blockedQuestion = await createPendingQuestion();
    const blockedRunId = "run-core-reg-blocked";
    let blockedPayload: Record<string, unknown> | undefined;
    mockedRunEmbeddedAttempt.mockImplementationOnce(async () => {
      const tool = registeredOperatorAnswerTool({
        sessionKey: SESSION_KEY,
        messageChannel: "webchat",
        senderIsOwner: true,
        runId: blockedRunId,
      });
      blockedPayload = parseToolPayload(
        await tool.execute("c-reg-1", { requestId: blockedQuestion, answer: "Approve" }),
      );
      return makeAttemptResult();
    });
    await runEmbeddedPiAgent({
      ...overflowBaseRunParams,
      sessionKey: SESSION_KEY,
      runId: blockedRunId,
      inputSystemEntry: { type: "session-end", text: "Worker ended.", idempotencyKey: "se-reg-1" },
    });
    expect(blockedPayload).toMatchObject({ status: "error", error: "owner_only" });
    expect(getOperatorRequest(blockedQuestion)?.status).toBe("pending");
    clearOperatorAnswerRunGate(blockedRunId);

    const allowedQuestion = await createPendingQuestion();
    const allowedRunId = "run-core-reg-allowed";
    let allowedPayload: Record<string, unknown> | undefined;
    mockedRunEmbeddedAttempt.mockImplementationOnce(async () => {
      const tool = registeredOperatorAnswerTool({
        sessionKey: SESSION_KEY,
        messageChannel: "webchat",
        senderIsOwner: true,
        runId: allowedRunId,
      });
      allowedPayload = parseToolPayload(
        await tool.execute("c-reg-2", { requestId: allowedQuestion, answer: "Approve" }),
      );
      return makeAttemptResult();
    });
    await runEmbeddedPiAgent({
      ...overflowBaseRunParams,
      sessionKey: SESSION_KEY,
      runId: allowedRunId,
      trigger: "user",
    });
    expect(allowedPayload).toMatchObject({ ok: true, answer: "Approve" });
    expect(getOperatorRequest(allowedQuestion)?.status).toBe("answered");
  });

  it("allows operator_answer on a native reply relayed to the asking chat with no origin", async () => {
    const { requestId: sourceRequestId } = await askOperator({
      question: "Finished step 1",
      expectReply: false,
      source: { kind: "agent", agentId: "main", sessionKey: SESSION_KEY },
      channels: [],
    });
    const sourceRequest = getOperatorRequest(sourceRequestId);
    if (!sourceRequest) {
      throw new Error("expected source operator request");
    }

    const delivered: Array<{
      idempotencyKey: string;
      input: Parameters<typeof operatorRequestTurnInput>[0];
    }> = [];
    const uninstallBridge = installOperatorChatBridge({
      appendPassive: async () => {},
      deliverTurn: async (params) => {
        delivered.push({ idempotencyKey: params.idempotencyKey, input: params.input });
      },
      chatTitle: () => "Main",
    });
    try {
      const relayed = await relayOperatorReplyToChat({
        request: sourceRequest,
        text: "Go ahead and approve the deploy",
        via: "telegram",
        replySessionKey: TG_DM_SESSION_KEY,
        replyMessageId: "tg-native-reply-1",
      });
      expect(relayed).toBe(true);
    } finally {
      uninstallBridge();
    }

    expect(delivered).toHaveLength(1);
    const turnInput = operatorRequestTurnInput(delivered[0].input);
    const prov = systemInputProvenance(turnInput);
    expect(prov.inputProvenance).toBeUndefined();

    const res = await runAndAnswer({
      ...prov,
      inputSystemEntry: toInputSystemEntry(turnInput, delivered[0].idempotencyKey),
    });
    expect(res.payload).toMatchObject({ ok: true, answer: "Approve" });
    expect(res.request?.status).toBe("answered");
  });

  it("supports queued own-app steers into a running owner turn, steered recordings, and blockOperatorAnswerForRun", async () => {
    const runId = "run-app-and-block";
    const sessionId = "sess-app-and-block";
    const pushed: object[] = [];
    const handle = makeHandle(runId, pushed);
    const tool = createOperatorAnswerTool(SESSION_KEY, { messageChannel: "webchat", senderIsOwner: true, runId });

    // 1. Queued Arc app message joining a running owner turn keeps operator_answer working.
    const appQuestion = await createPendingQuestion();
    let appPayload: Record<string, unknown> | undefined;
    mockedRunEmbeddedAttempt.mockImplementationOnce(async () => {
      setActiveEmbeddedRun(sessionId, handle, SESSION_KEY, "main");
      try {
        const appProv: InputProvenance = { kind: "external_user", sourceChannel: "arc-app", origin: "operator" };
        expect(steerIntoActiveRun(sessionId, "Approve from app", { source: "user", inputProvenance: appProv })).toBe(
          true,
        );
        notifyMidTurnSteerDrained(pushed.at(-1));
        appPayload = parseToolPayload(await tool.execute("c-app", { requestId: appQuestion, answer: "Approve" }));

        // 2. Exported setter re-blocks the run, and a steered long recording lifts it again.
        blockOperatorAnswerForRun(runId);
        const reblockedQuestion = await createPendingQuestion();
        const reblocked = parseToolPayload(
          await tool.execute("c-reblock", { requestId: reblockedQuestion, answer: "Approve" }),
        );
        expect(reblocked).toMatchObject({ status: "error", error: "owner_only" });

        expect(
          steerSystemEntryIntoActiveRun(
            sessionId,
            {
              type: "audio-transcript-ready",
              text: "Long voice note transcript.",
              idempotencyKey: "at-steer-1",
              data: { source: "audio-transcript" },
            },
            { messageOrigin: "operator" },
          ),
        ).toBe(true);
        notifyMidTurnSteerDrained(pushed.at(-1));
        const afterRecording = parseToolPayload(
          await tool.execute("c-rec", { requestId: reblockedQuestion, answer: "Approve" }),
        );
        expect(afterRecording).toMatchObject({ ok: true, answer: "Approve" });
      } finally {
        clearActiveEmbeddedRun(sessionId, handle, SESSION_KEY);
      }
      return makeAttemptResult();
    });

    await runEmbeddedPiAgent({
      ...overflowBaseRunParams,
      sessionId,
      sessionKey: SESSION_KEY,
      runId,
      trigger: "user",
      senderIsOwner: true,
      ownerAuthoritySource: "connection",
      inputProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
    });
    expect(appPayload).toMatchObject({ ok: true, answer: "Approve" });
  });
});
