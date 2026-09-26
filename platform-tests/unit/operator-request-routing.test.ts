/**
 * Where an operator request's answer goes, and what the chats it touches are
 * told (`runtime/src/channels/operator/request-entries.ts`).
 *
 * mai, 2026-09-26: an agent in a chat sent the operator a Telegram message and
 * the operator replied. The reply ran in Telegram's own conversation, whose
 * copy of the message named neither the chat nor the request, and the chat
 * that asked never heard back. The registry now:
 *
 * - names the source on the copy in the channel conversation (`sent`),
 * - hands every answer to an agent's question, from any channel, the app or a
 *   harness, back to the chat that asked (`answered`),
 * - and lets the hook mark the channel conversation (`routed`, covered with
 *   the hook in operator-channel-hooks.test.ts).
 *
 * The session writers are injected at gateway boot; here they are recorded.
 */

import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeOrchestrationDb as closeDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../runtime/src/easy-db/orchestration-store.js";
import {
  askOperator,
  clearOperatorChannelAdapters,
  notifyOperator,
  respondToOperatorRequest,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  type OperatorChannelTargets,
} from "../../runtime/src/channels/operator/registry.js";
import {
  installOperatorChatBridge,
  type OperatorChatBridge,
} from "../../runtime/src/channels/operator/request-entries.js";

type Delivered = Parameters<OperatorChatBridge["deliverTurn"]>[0];
type Appended = Parameters<OperatorChatBridge["appendPassive"]>[0];

const ASKING_CHAT = "agent:main:aa:chat-1";
const TELEGRAM_CONVERSATION = "agent:main:main";

let tmpDb: string;
let delivered: Delivered[];
let appended: Appended[];
let uninstall: (() => void) | null;

function configure(channels: OperatorChannelTargets, routing: Record<string, string[]> = {}): void {
  setOperatorConfigReader(() => ({ channels, routing }));
}

function install(overrides: Partial<OperatorChatBridge> = {}): void {
  uninstall = installOperatorChatBridge({
    appendPassive: async (params) => {
      appended.push(params);
    },
    deliverTurn: async (params) => {
      delivered.push(params);
    },
    chatTitle: (sessionKey) => (sessionKey === ASKING_CHAT ? "Release checklist" : undefined),
    ...overrides,
  });
}

beforeEach(() => {
  const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "operator-routing-"));
  tmpDb = nodePath.join(dir, "test.db");
  setDbPathForTests(tmpDb);
  clearOperatorChannelAdapters();
  delivered = [];
  appended = [];
  uninstall = null;
  // The session-aware outbound reports the conversation it copied the message into.
  setOperatorOutboundSender(async () => ({
    ok: true,
    messageId: "m-1",
    conversationId: "c-1",
    sessionKey: TELEGRAM_CONVERSATION,
  }));
  configure({ telegram: [{ chat_id: "c-1" }] }, { normal: ["telegram"] });
});

afterEach(() => {
  uninstall?.();
  closeDb();
  setDbPathForTests(null);
  setOperatorConfigReader(null);
  setOperatorOutboundSender(null);
  clearOperatorChannelAdapters();
  try {
    nodeFs.rmSync(nodePath.dirname(tmpDb), { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

describe("the copy in the channel conversation names where it came from (sent)", () => {
  it("names the asking chat and the request on a question", async () => {
    install();
    const { requestId } = await askOperator({
      question: "ship the release?",
      source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
    });

    expect(appended).toHaveLength(1);
    expect(appended[0]).toMatchObject({
      sessionKey: TELEGRAM_CONVERSATION,
      type: "operator-request",
      severity: "info",
      rollupKey: `operator-request:${requestId}`,
      modelContextLimit: 1,
      idempotencyKey: `operator-request:${requestId}:sent:${TELEGRAM_CONVERSATION}`,
      data: {
        source: "operator-request",
        event: "sent",
        requestId,
        kind: "ask",
        fromLabel: `agent main's chat "Release checklist"`,
        fromSessionKey: ASKING_CHAT,
        uiMessage: "Question from “Release checklist”",
      },
    });
    expect(appended[0].text).toContain(
      `Operator request ${requestId} was sent to the operator from agent main's chat "Release checklist", as a question: "ship the release?".`,
    );
  });

  it("calls a notice a notice, and says nothing is waiting for a reply", async () => {
    install();
    const { requestId } = await notifyOperator({
      message: "the build is green",
      source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
    });

    expect(appended).toHaveLength(1);
    expect(appended[0].data).toMatchObject({ event: "sent", kind: "notice", requestId });
    expect(appended[0].text).toContain("as a one-way notice");
    expect(appended[0].text).toContain("Nothing is waiting for a reply to it.");
  });

  it("names a chat with no title by its key, and a source with no chat by what it is", async () => {
    install();
    await askOperator({
      question: "a?",
      source: { kind: "agent", agentId: "planner", sessionKey: "agent:planner:aa:7" },
    });
    await askOperator({
      question: "b?",
      source: { kind: "flow", runId: "run-1", dispatchId: "d-1", stepName: "approve" },
    });

    expect(appended.map((entry) => entry.data.fromLabel)).toEqual([
      "agent planner's chat agent:planner:aa:7",
      'flow step "approve" (run run-1)',
    ]);
  });

  it("writes nothing when the send reports no conversation, as the email fallback does", async () => {
    install();
    setOperatorOutboundSender(async () => ({ ok: true, messageId: "m-1", conversationId: "c-1" }));
    await askOperator({ question: "q?", source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT } });
    expect(appended).toEqual([]);
  });

  it("never fails the send when the line cannot be written", async () => {
    install({
      appendPassive: async () => {
        throw new Error("lane closed");
      },
    });
    const result = await askOperator({
      question: "q?",
      source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
    });
    expect(result.notifiedChannels).toEqual(["telegram", "in-app"]);
  });
});

describe("an answer goes back to the chat that asked (answered)", () => {
  async function ask(source: Parameters<typeof askOperator>[0]["source"]): Promise<string> {
    const { requestId } = await askOperator({ question: "ship the release?", source });
    return requestId;
  }

  it("delivers an answer made in the app", async () => {
    install();
    const requestId = await ask({ kind: "agent", agentId: "main", sessionKey: ASKING_CHAT });

    const result = await respondToOperatorRequest({ requestId, answer: "yes", via: "in-app" });

    expect(result.sourceHandled).toBe(true);
    expect(delivered).toHaveLength(1);
    expect(delivered[0].sessionKey).toBe(ASKING_CHAT);
    expect(delivered[0].input.text).toContain(`The operator answered your question (operator request ${requestId}) in the Easy app.`);
    expect(delivered[0].input.data).toMatchObject({ event: "answered", uiMessage: "The operator answered in the Easy app" });
  });

  it("says so when a connected coding tool answered for the operator", async () => {
    install();
    const requestId = await ask({ kind: "agent", agentId: "main", sessionKey: ASKING_CHAT });

    await respondToOperatorRequest({
      requestId,
      answer: "yes",
      via: "mcp",
      from: { senderId: "contact_1", displayName: "Claude Code" },
    });

    expect(delivered[0].input.text).toContain(
      "Claude Code (a coding tool connected over MCP, answering for the operator) answered your question",
    );
    expect(delivered[0].input.data).toMatchObject({ uiMessage: "Claude Code answered over MCP" });
  });

  it("does not hand an answer back to the chat the reply was made in", async () => {
    install();
    const requestId = await ask({ kind: "agent", agentId: "main", sessionKey: TELEGRAM_CONVERSATION });

    const result = await respondToOperatorRequest({
      requestId,
      answer: "yes",
      via: "telegram",
      from: { conversationId: "c-1", sessionKey: TELEGRAM_CONVERSATION },
    });

    // Handled: the chat already has the answer as the operator's own message.
    expect(result.sourceHandled).toBe(true);
    expect(delivered).toEqual([]);
  });

  it("leaves a request with no chat to answer alone", async () => {
    install();
    const requestId = await ask({ kind: "agent", agentId: "ui" });

    const result = await respondToOperatorRequest({ requestId, answer: "yes", via: "in-app" });

    expect(result).toMatchObject({ ok: true, sourceHandled: false });
    expect(delivered).toEqual([]);
  });

  it("does nothing, and says it did nothing, before the gateway installs its writers", async () => {
    const requestId = await ask({ kind: "agent", agentId: "main", sessionKey: ASKING_CHAT });
    const result = await respondToOperatorRequest({ requestId, answer: "yes", via: "in-app" });
    expect(result).toMatchObject({ ok: true, sourceHandled: false });
  });

  it("keeps the answer when the delivery fails, and reports the failure", async () => {
    install({
      deliverTurn: async () => {
        throw new Error("chat deleted");
      },
    });
    const requestId = await ask({ kind: "agent", agentId: "main", sessionKey: ASKING_CHAT });

    const result = await respondToOperatorRequest({ requestId, answer: "yes", via: "in-app" });

    expect(result).toMatchObject({ ok: true, sourceHandled: false, request: { status: "answered", answer: "yes" } });
  });

  it("answers once: a second reply to the same request finds it already answered", async () => {
    install();
    const requestId = await ask({ kind: "agent", agentId: "main", sessionKey: ASKING_CHAT });

    await respondToOperatorRequest({ requestId, answer: "yes", via: "telegram" });
    const second = await respondToOperatorRequest({ requestId, answer: "no, wait", via: "in-app" });

    expect(second).toMatchObject({ ok: false, error: "already_answered" });
    expect(delivered).toHaveLength(1);
  });
});
