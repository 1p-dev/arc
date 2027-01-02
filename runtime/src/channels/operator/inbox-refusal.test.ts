import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onArcChanged } from "../../arc-live/events.js";
import { GATEWAY_CLIENT_IDS } from "../../gateway/protocol/client-info.js";
import { operatorHandlers } from "../../gateway/server-methods/operator.js";
import type { GatewayClient } from "../../gateway/server-methods/types.js";
import {
  clearNotificationChannelsForTests,
  createWebUiNotificationChannel,
  registerNotificationChannel,
} from "../../notifications/index.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import { buildSystemEntryMessage } from "../../sessions/system-entry.js";
import {
  computeOperatorConversationState,
  loadOpenOperatorReplyTurns,
  observeOperatorReplyAssistantOutput,
  observeOperatorReplyRunProgress,
  resetOperatorConversationStateForTests,
} from "./conversation-state.js";
import type { InboxHeldReply, InboxThreadMessage, InboxThreadPointer } from "./inbox-conversation-contract.js";
import {
  extractPointedTurnMessages,
  summarizeRecentThreadForPrompt,
  type RawTranscriptMessage,
} from "./inbox-thread.js";
import {
  askOperator,
  clearOperatorChannelAdapters,
  getOperatorInboxThread,
  getOperatorRequest,
  replyToOperatorRequest,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  stopOperatorDeadlineTimer,
} from "./registry.js";
import { installOperatorChatBridge, isSameAgentSessionKey } from "./request-entries.js";

const SESSION = "agent:alpha:aa:inbox-refusal";
const POINTER: InboxThreadPointer = {
  sessionKey: SESSION,
  sessionId: "sid-refusal",
  runId: "run-reply-1",
  userMessageId: "msg-op-1",
  at: "2026-12-29T10:00:00.000Z",
};

function operatorRow(id = POINTER.userMessageId, text = "Can you check that?"): RawTranscriptMessage {
  return {
    role: "user",
    content: [{ type: "text", text }],
    timestamp: Date.parse("2026-12-29T10:00:00.000Z"),
    clientMessageId: id,
    playerOneSystem: { type: "operator-request", data: { event: "reply", replyText: text } },
  };
}

function failedAssistantRow(errorMessage: string): RawTranscriptMessage {
  return {
    role: "assistant",
    stopReason: "error",
    errorMessage,
    content: [],
    timestamp: Date.parse("2026-12-29T10:00:01.000Z"),
  };
}

function refusalSystemRow(params: {
  runId?: string;
  type?: "auth" | "billing" | "api-error" | "context-overflow";
  text?: string;
  data?: Record<string, unknown>;
}): RawTranscriptMessage {
  const runId = params.runId ?? POINTER.runId;
  return buildSystemEntryMessage({
    type: params.type ?? "auth",
    severity: "error",
    text: params.text ?? "Provider error",
    data: { runId, ...params.data },
    idempotencyKey: `${runId}:system-error`,
    now: Date.parse("2026-12-29T10:00:02.000Z"),
  }) as unknown as RawTranscriptMessage;
}

describe("inbox turn refusal projection", () => {
  it("projects 401, 402, and 400 refusals in the chat's words with next steps and strips raw errors and keys", () => {
    const leakedKey = "sk-1234567890abcdef"; // secret-scan-ok: test fixture
    const authWithNoAnswer = extractPointedTurnMessages({
      pointer: POINTER,
      transcriptMessages: [
        operatorRow(),
        failedAssistantRow(`401 Incorrect API key provided: ${leakedKey}`),
        refusalSystemRow({
          type: "auth",
          data: {
            rawError: `401 Incorrect API key provided: ${leakedKey}`,
            modelFailure: {
              reason: "auth_permanent",
              provider: "openai",
              title: "GPT-5 can't answer right now",
              message: "OpenAI doesn't accept this API key any more.",
              action: { label: "Replace the key", path: "/admin/accounts" },
              attempts: [
                { provider: "openai", model: "gpt-5", error: `Bearer ${leakedKey}`, reason: "auth_permanent" },
              ],
              errors: [`Bearer ${leakedKey}`],
              why: `401 ${leakedKey}`,
              noAnswer: {
                model: "GPT-5",
                lines: [{ name: "Work key", provider: "OpenAI", product: "OpenAI API", reason: "key_refused" }],
                canFix: [{ account: "Work key", provider: "OpenAI", product: "OpenAI API", fix: "replace_key" }],
              },
            },
          },
        }),
      ],
    });
    expect(authWithNoAnswer).toHaveLength(2);
    const authMsg = authWithNoAnswer[1];
    expect(authMsg.role).toBe("agent");
    expect(authMsg.runId).toBe(POINTER.runId);
    expect(authMsg.system?.severity).toBe("error");
    expect(authMsg.system?.type).toBe("auth");
    expect(authMsg.system?.data?.rawError).toBeUndefined();
    const authMf = authMsg.system?.data?.modelFailure as Record<string, unknown>;
    expect(authMf.title).toBe("GPT-5 can't answer right now");
    expect(authMf.attempts).toEqual([]);
    expect(authMf.errors).toEqual([]);
    expect(authMf.why).toBe("");
    expect(authMf.noAnswer).toBeDefined();
    expect(JSON.stringify(authMsg)).not.toContain("sk-123");
    expect(JSON.stringify(authMsg)).not.toContain("Incorrect API key provided");

    const billing402 = extractPointedTurnMessages({
      pointer: POINTER,
      transcriptMessages: [
        operatorRow(),
        failedAssistantRow("HTTP 402 Payment Required: insufficient credits"),
        refusalSystemRow({
          type: "billing",
          data: { rawError: `HTTP 402 Payment Required: insufficient credits (${leakedKey})` },
        }),
      ],
    });
    expect(billing402).toHaveLength(2);
    const billingMf = billing402[1].system?.data?.modelFailure as Record<string, unknown>;
    expect(billingMf.reason).toBe("billing");
    expect(billingMf.title).toBe("Provider credits are exhausted");
    expect(String(billingMf.message)).toContain("Add credits");
    expect(JSON.stringify(billing402[1])).not.toContain("Payment Required");
    expect(JSON.stringify(billing402[1])).not.toContain("sk-123");

    const badReq400 = extractPointedTurnMessages({
      pointer: POINTER,
      transcriptMessages: [
        operatorRow(),
        failedAssistantRow("HTTP 400 Bad Request: maximum context length exceeded"),
        refusalSystemRow({
          type: "context-overflow",
          data: { rawError: "HTTP 400 Bad Request: maximum context length exceeded" },
        }),
      ],
    });
    expect(badReq400).toHaveLength(2);
    const badReqMf = badReq400[1].system?.data?.modelFailure as Record<string, unknown>;
    expect(badReqMf.reason).toBe("context_too_small");
    expect(String(badReqMf.message)).toContain("Compact the conversation");
    expect(JSON.stringify(badReq400[1])).not.toContain("maximum context length exceeded");

    const generic400 = extractPointedTurnMessages({
      pointer: POINTER,
      transcriptMessages: [
        operatorRow(),
        refusalSystemRow({
          type: "api-error",
          data: { rawError: `HTTP 400 unexpected provider failure ${leakedKey}` },
        }),
      ],
    });
    expect(generic400).toHaveLength(2);
    const genericMf = generic400[1].system?.data?.modelFailure as Record<string, unknown>;
    expect(String(genericMf.title)).toBe("A provider returned an error we could not read");
    expect(JSON.stringify(generic400[1])).not.toContain("unexpected provider failure");
    expect(JSON.stringify(generic400[1])).not.toContain("sk-123");

    // Strips trace and data.error, redacts sensitive text in title, and preserves startRefused rows.
    const traced = extractPointedTurnMessages({
      pointer: POINTER,
      transcriptMessages: [
        operatorRow(),
        refusalSystemRow({
          type: "auth",
          data: {
            error: `raw error ${leakedKey}`,
            modelFailure: {
              reason: "auth_permanent",
              title: `Key rejected: ${leakedKey}`,
              message: "Reconnect your provider.",
              trace: [{ provider: "openai", detail: leakedKey }],
              attempts: [],
            },
          },
        }),
      ],
    });
    const tracedMsg = traced[1];
    const tracedMf = tracedMsg.system?.data?.modelFailure as Record<string, unknown>;
    expect(tracedMsg.system?.data?.error).toBeUndefined();
    expect(tracedMf.trace).toEqual([]);
    expect(String(tracedMf.title)).not.toContain(leakedKey);
    expect(JSON.stringify(tracedMsg)).not.toContain(leakedKey);

    const startRefused = extractPointedTurnMessages({
      pointer: POINTER,
      transcriptMessages: [
        operatorRow(),
        refusalSystemRow({
          type: "api-error",
          text: "⚠️ Could not start. Try again later.",
          data: { startRefused: true, rawError: `internal ${leakedKey}` },
        }),
      ],
    });
    expect(startRefused).toHaveLength(2);
    expect(startRefused[1].system?.data?.startRefused).toBe(true);
    expect(startRefused[1].system?.data?.modelFailure).toBeUndefined();
    expect(startRefused[1].parts[0]).toMatchObject({ type: "text" });
    expect((startRefused[1].parts[0] as { text: string }).text).toContain("Could not start");
    expect(JSON.stringify(startRefused[1])).not.toContain("sk-123");
  });

  it("ignores refusals from another runId in the same chat and cardOnly failure rows", () => {
    const otherRun = extractPointedTurnMessages({
      pointer: POINTER,
      transcriptMessages: [
        operatorRow(),
        refusalSystemRow({ runId: "run-other-99", type: "auth", data: { rawError: "401 unauthorized" } }),
      ],
    });
    expect(otherRun).toHaveLength(1);
    expect(otherRun[0].role).toBe("operator");

    const cardOnly = extractPointedTurnMessages({
      pointer: POINTER,
      transcriptMessages: [
        operatorRow(),
        refusalSystemRow({
          runId: POINTER.runId,
          type: "auth",
          data: { cardOnly: true, rawError: "401 unauthorized" },
        }),
      ],
    });
    expect(cardOnly).toHaveLength(1);
  });

  it("shows only the answer once the agent answers that reply after a failure in the same turn", () => {
    const answeredAfterRefusal = extractPointedTurnMessages({
      pointer: POINTER,
      transcriptMessages: [
        operatorRow(),
        failedAssistantRow("401 unauthorized"),
        refusalSystemRow({ runId: POINTER.runId, type: "auth", data: { rawError: "401 unauthorized" } }),
        {
          role: "assistant",
          content: [{ type: "text", text: "Checked — everything is green." }],
          timestamp: Date.parse("2026-12-29T10:02:00.000Z"),
        },
      ],
    });
    expect(answeredAfterRefusal).toHaveLength(2);
    expect(answeredAfterRefusal[1].role).toBe("agent");
    expect(answeredAfterRefusal[1].system).toBeUndefined();
    expect(answeredAfterRefusal[1].parts).toEqual([{ type: "text", text: "Checked — everything is green." }]);
  });

  it("keeps stopped turns as interrupted notices rather than refusals", () => {
    const stopped = extractPointedTurnMessages({
      pointer: POINTER,
      transcriptMessages: [
        operatorRow(),
        {
          role: "assistant",
          content: [{ type: "text", text: "[Response interrupted by user]" }],
          timestamp: Date.parse("2026-12-29T10:00:05.000Z"),
          playerOneSystem: { type: "abort", data: { reason: "user_stop", runId: POINTER.runId } },
        },
      ],
    });
    expect(stopped).toHaveLength(2);
    expect(stopped[1].system).toBeUndefined();
    expect(stopped[1].parts).toEqual([{ type: "text", text: "[Response interrupted by user]" }]);
  });

  it("omits refusal entries and account details from agent prompt summaries", () => {
    const messages = extractPointedTurnMessages({
      pointer: POINTER,
      transcriptMessages: [
        operatorRow(POINTER.userMessageId, "Please check billing"),
        refusalSystemRow({
          type: "auth",
          data: {
            modelFailure: {
              reason: "auth_permanent",
              title: "GPT-5 can't answer right now",
              message: "Owner Secret Account: OpenAI doesn't accept this API key any more.",
              noAnswer: {
                model: "GPT-5",
                lines: [
                  { name: "Owner Secret Account", provider: "OpenAI", product: "OpenAI API", reason: "key_refused" },
                ],
              },
            },
          },
        }),
      ],
    });
    const summary = summarizeRecentThreadForPrompt(messages);
    expect(summary).toEqual(["Operator: Please check billing"]);
    expect(summary.join("\n")).not.toContain("Owner Secret Account");
    expect(summary.join("\n")).not.toContain("API key");

    // Refusal rows are filtered before slicing to maxMessages so they don't displace real messages.
    const sixReal: InboxThreadMessage[] = Array.from({ length: 6 }, (_, i) => ({
      id: `m-${i}`,
      role: i % 2 === 0 ? "operator" : "agent",
      at: `2026-12-29T10:0${i}:00.000Z`,
      parts: [{ type: "text", text: `Line ${i + 1}` }],
    }));
    const withTrailingRefusals: InboxThreadMessage[] = [...sixReal, messages[1], messages[1]];
    expect(summarizeRecentThreadForPrompt(withTrailingRefusals, { maxMessages: 6 })).toHaveLength(6);
  });
});

describe("inbox turn refusal state, persistence, owner gating, and reply-again", () => {
  let tempDir: string;
  let uninstallBridge: (() => void) | undefined;
  let replyCounter = 0;
  let transcriptsByRunId: Map<string, InboxThreadMessage[]>;
  let heldRepliesByRequestId: Map<string, InboxHeldReply[]>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-29T10:00:00.000Z"));
    tempDir = mkdtempSync(join(tmpdir(), "player-one-inbox-refusal-"));
    setOrchestrationDbPathForTests(join(tempDir, "orchestration.db"));
    setPlayerOneDbPathForTests(join(tempDir, "player-one.db"));
    getOrchestrationDb();
    resetOperatorConversationStateForTests();
    replyCounter = 0;
    transcriptsByRunId = new Map();
    heldRepliesByRequestId = new Map();

    clearNotificationChannelsForTests();
    registerNotificationChannel(
      createWebUiNotificationChannel({
        emitAlert: () => undefined,
        hasConnectedBrowser: () => false,
      }),
    );
    setOperatorConfigReader(() => ({
      channels: {},
      routing: { default: ["in-app"], normal: ["in-app"], urgent: ["in-app"], low: ["in-app"] },
    }));
    setOperatorOutboundSender(async () => ({ ok: true }));

    uninstallBridge = installOperatorChatBridge({
      appendPassive: async () => {},
      deliverTurn: async () => {},
      deliverReplyTurn: async () => {
        replyCounter += 1;
        return {
          delivered: true,
          runId: `run-reply-${replyCounter}`,
          userMessageId: `msg-op-${replyCounter}`,
          sessionId: "sid-refusal",
        };
      },
      resolveReplySession: async ({ preferredSessionKey }) => ({
        ok: true,
        sessionKey: preferredSessionKey ?? SESSION,
        sessionId: "sid-refusal",
        changed: false,
        createdFresh: false,
      }),
      readThreadTurn: async (pointer) => transcriptsByRunId.get(pointer.runId) ?? [],
      listHeldReplies: (ids) => {
        const out = new Map<string, InboxHeldReply[]>();
        for (const id of ids ?? heldRepliesByRequestId.keys()) {
          const rows = heldRepliesByRequestId.get(id);
          if (rows && rows.length > 0) {
            out.set(id, rows);
          }
        }
        return out;
      },
      canReplyToSession: (asking, target) => isSameAgentSessionKey(asking, target) && asking === target,
      chatTitle: () => "Alpha Chat",
    });
  });

  afterEach(() => {
    uninstallBridge?.();
    uninstallBridge = undefined;
    stopOperatorDeadlineTimer();
    clearOperatorChannelAdapters();
    clearNotificationChannelsForTests();
    resetOperatorConversationStateForTests();
    closeOrchestrationDb();
    closePlayerOneDb();
    setOrchestrationDbPathForTests(null);
    setPlayerOneDbPathForTests(null);
    rmSync(tempDir, { recursive: true, force: true });
    vi.useRealTimers();
  });

  it("persists refused state across restart, ignores other runs and stops, and clears on answer/reply", async () => {
    const asked = await askOperator({
      question: "Ship the patch?",
      source: { kind: "agent", agentId: "alpha", sessionKey: SESSION },
      replyTo: SESSION,
    });
    const replied = await replyToOperatorRequest({
      requestId: asked.requestId,
      message: "Check tests first",
      via: "in-app",
    });
    expect(replied.ok).toBe(true);
    const runId = replied.request!.replyTurnRunId!;
    expect(computeOperatorConversationState(getOperatorRequest(asked.requestId)!)).toBe("answering");

    // Unrelated run failing in the same chat does not mark this entry refused.
    observeOperatorReplyRunProgress({ type: "end", chatId: SESSION, runId: "run-unrelated", outcome: "failed" });
    expect(computeOperatorConversationState(getOperatorRequest(asked.requestId)!)).toBe("answering");

    // Stopping this reply turn is not a refusal.
    observeOperatorReplyRunProgress({ type: "end", chatId: SESSION, runId, outcome: "stopped" });
    expect(computeOperatorConversationState(getOperatorRequest(asked.requestId)!)).toBe("answering");

    // Failing this reply turn stamps replyRefusedAt and notifies listeners.
    const changes: Array<{ sessionKey?: string; reason?: string }> = [];
    const off = onArcChanged((ev) => {
      if (ev.what === "session") {
        changes.push({ sessionKey: ev.sessionKey, reason: ev.reason });
      }
    });
    vi.advanceTimersByTime(2_000);
    observeOperatorReplyRunProgress({ type: "end", chatId: SESSION, runId, outcome: "failed" });
    off();
    expect(changes.some((c) => c.sessionKey === SESSION && c.reason === "question")).toBe(true);

    // Persists across restart without reading any transcript.
    resetOperatorConversationStateForTests();
    loadOpenOperatorReplyTurns();
    const afterRestart = getOperatorRequest(asked.requestId)!;
    expect(afterRestart.replyRefusedAt).toBeTruthy();
    expect(computeOperatorConversationState(afterRestart)).toBe("refused");

    // Outage-held and outage-waiting states still take precedence over refused.
    expect(computeOperatorConversationState(afterRestart, Date.now(), { hasHeldReply: true })).toBe("not_delivered");
    expect(computeOperatorConversationState(afterRestart, Date.now(), { hasWaitingReply: true })).toBe("answering");

    // Settled rows never report refused even if a stale replyRefusedAt remains.
    expect(computeOperatorConversationState({ ...afterRestart, status: "answered" })).not.toBe("refused");
    expect(computeOperatorConversationState({ ...afterRestart, status: "dismissed" })).not.toBe("refused");

    // When the agent answers that reply after all, refused clears and becomes replied.
    vi.advanceTimersByTime(2_000);
    observeOperatorReplyAssistantOutput({ sessionKey: SESSION, runId, text: "All tests pass.", aborted: false });
    const afterAnswer = getOperatorRequest(asked.requestId)!;
    expect(afterAnswer.replyRefusedAt).toBeUndefined();
    expect(computeOperatorConversationState(afterAnswer)).toBe("replied");

    // And the operator can reply again from a refused entry, returning it to answering.
    const second = await replyToOperatorRequest({
      requestId: asked.requestId,
      message: "Try once more",
      via: "in-app",
    });
    const run2 = second.request!.replyTurnRunId!;
    vi.advanceTimersByTime(2_000);
    observeOperatorReplyRunProgress({ type: "end", chatId: SESSION, runId: run2, outcome: "failed" });
    expect(computeOperatorConversationState(getOperatorRequest(asked.requestId)!)).toBe("refused");

    vi.advanceTimersByTime(2_000);
    const third = await replyToOperatorRequest({
      requestId: asked.requestId,
      message: "Key is fixed now",
      via: "in-app",
    });
    expect(third.ok).toBe(true);
    expect(third.request!.replyRefusedAt).toBeUndefined();
    expect(computeOperatorConversationState(getOperatorRequest(asked.requestId)!)).toBe("answering");
  });

  it("keeps stopped turns un-replied, catches up refusals, skips waiting replies, and gates non-owners", async () => {
    // Opening a stopped turn must leave agentRepliedAt unset and never flip conversationState to "replied".
    const stoppedAsk = await askOperator({
      question: "Deploy today?",
      source: { kind: "agent", agentId: "alpha", sessionKey: SESSION },
      replyTo: SESSION,
    });
    const stoppedReply = await replyToOperatorRequest({
      requestId: stoppedAsk.requestId,
      message: "Hold on",
      via: "in-app",
    });
    const stoppedRunId = stoppedReply.request!.replyTurnRunId!;
    const stoppedPointer: InboxThreadPointer = {
      sessionKey: SESSION,
      sessionId: "sid-refusal",
      runId: stoppedRunId,
      userMessageId: stoppedReply.userMessageId!,
      at: stoppedReply.replyTurnAt!,
    };
    transcriptsByRunId.set(
      stoppedRunId,
      extractPointedTurnMessages({
        pointer: stoppedPointer,
        transcriptMessages: [
          operatorRow(stoppedPointer.userMessageId, "Hold on"),
          {
            role: "assistant",
            content: [{ type: "text", text: "[Response interrupted by user]" }],
            timestamp: Date.parse("2026-12-29T10:00:05.000Z"),
            playerOneSystem: { type: "abort", data: { reason: "user_stop", runId: stoppedRunId } },
          },
        ],
      }),
    );
    const stoppedThread = await getOperatorInboxThread(stoppedAsk.requestId);
    expect(stoppedThread.ok).toBe(true);
    if (stoppedThread.ok) {
      expect(stoppedThread.thread.conversationState).toBe("answering");
      expect(stoppedThread.request.agentRepliedAt).toBeUndefined();
    }
    expect(getOperatorRequest(stoppedAsk.requestId)?.agentRepliedAt).toBeUndefined();

    // Missed refusal: a refusal in the transcript without replyRefusedAt backfills DB and request payload.
    const asked2 = await askOperator({
      question: "Check staging?",
      source: { kind: "agent", agentId: "alpha", sessionKey: SESSION },
      replyTo: SESSION,
    });
    const replied2 = await replyToOperatorRequest({
      requestId: asked2.requestId,
      message: "Look now",
      via: "in-app",
    });
    const run2 = replied2.request!.replyTurnRunId!;
    transcriptsByRunId.set(run2, [
      {
        id: "msg-op-2",
        role: "operator",
        at: "2026-12-29T10:00:00.000Z",
        runId: run2,
        parts: [{ type: "text", text: "Look now" }],
      },
      {
        id: `${run2}:system-error`,
        role: "agent",
        at: "2026-12-29T10:00:10.000Z",
        runId: run2,
        parts: [{ type: "text", text: "⚠️ Provider credits are exhausted." }],
        system: { type: "billing", severity: "error", data: { runId: run2 } },
      },
    ]);
    const ownerClient = {
      connect: {
        role: "operator",
        scopes: ["operator.admin", "operator.write"],
        device: { id: "dev-owner" },
        client: { id: GATEWAY_CLIENT_IDS.CONTROL_UI, mode: "webchat", version: "1.0.0", platform: "web" },
      },
    } as GatewayClient;
    let ownerOk = false;
    let ownerPayload: Record<string, unknown> = {};
    await operatorHandlers["operator.inboxThread"]({
      params: { id: asked2.requestId },
      client: ownerClient,
      respond: (succeeded: boolean, body: unknown) => {
        ownerOk = succeeded;
        ownerPayload = (body ?? {}) as Record<string, unknown>;
      },
    } as never);
    expect(ownerOk).toBe(true);
    expect(ownerPayload.conversationState).toBe("refused");
    expect((ownerPayload.request as Record<string, unknown>).conversationState).toBe("refused");
    expect(getOperatorRequest(asked2.requestId)?.replyRefusedAt).toBeTruthy();

    // Waiting reply: opening while a reply is waiting to retry must not write replyRefusedAt.
    const waitingAsk = await askOperator({
      question: "Retry during outage?",
      source: { kind: "agent", agentId: "alpha", sessionKey: SESSION },
      replyTo: SESSION,
    });
    const waitingReply = await replyToOperatorRequest({
      requestId: waitingAsk.requestId,
      message: "Keep trying",
      via: "in-app",
    });
    const waitingRunId = waitingReply.request!.replyTurnRunId!;
    heldRepliesByRequestId.set(waitingAsk.requestId, [
      {
        deliveryId: "del-wait-1",
        idempotencyKey: waitingReply.userMessageId!,
        sessionKey: SESSION,
        kind: "reply",
        state: "waiting",
        words: "Keep trying",
        fileNames: [],
        outage: true,
        nextAttemptAt: "2026-12-29T10:05:00.000Z",
        createdAt: "2026-12-29T10:00:00.000Z",
        updatedAt: "2026-12-29T10:00:05.000Z",
      },
    ]);
    transcriptsByRunId.set(waitingRunId, [
      {
        id: waitingReply.userMessageId!,
        role: "operator",
        at: "2026-12-29T10:00:00.000Z",
        runId: waitingRunId,
        parts: [{ type: "text", text: "Keep trying" }],
      },
      {
        id: `${waitingRunId}:system-error`,
        role: "agent",
        at: "2026-12-29T10:00:05.000Z",
        runId: waitingRunId,
        parts: [{ type: "text", text: "⚠️ Every configured provider is busy." }],
        system: { type: "overloaded", severity: "warn", data: { runId: waitingRunId } },
      },
    ]);
    const waitingThread = await getOperatorInboxThread(waitingAsk.requestId);
    expect(waitingThread.ok).toBe(true);
    if (waitingThread.ok) {
      expect(waitingThread.thread.conversationState).toBe("answering");
      expect(waitingThread.request.replyRefusedAt).toBeUndefined();
    }
    expect(getOperatorRequest(waitingAsk.requestId)?.replyRefusedAt).toBeUndefined();

    // Non-owner callers (e.g. an API-key client without owner authority) get nothing from operator.inboxThread.
    const nonOwnerClient = {
      connect: {
        role: "operator",
        scopes: ["operator.write"],
        client: { id: GATEWAY_CLIENT_IDS.CONTROL_UI, mode: "webchat", version: "1.0.0", platform: "web" },
      },
      internal: {
        apiKeyCaller: {
          keyId: "key-1",
          contactId: "contact-other",
          displayName: "External Caller",
          scopes: ["operator.write"],
          allowedMethods: new Set(["operator.inboxThread"]),
        },
      },
    } as unknown as GatewayClient;

    let ok = true;
    let payload: unknown;
    await operatorHandlers["operator.inboxThread"]({
      params: { id: asked2.requestId },
      client: nonOwnerClient,
      respond: (succeeded: boolean, body: unknown) => {
        ok = succeeded;
        payload = body;
      },
    } as never);
    expect(ok).toBe(false);
    expect(JSON.stringify(payload ?? "")).not.toContain("Provider credits");
  });
});
