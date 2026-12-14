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
import { createOperatorAnswerTool } from "../../runtime/src/agents/tools/operator/answer.js";
import { renderOpenOperatorQuestionsSection } from "../../runtime/src/channels/operator/open-questions.js";
import {
  askOperator,
  clearOperatorChannelAdapters,
  notifyOperator,
  respondToOperatorRequest,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  timeoutPastDeadline,
  type OperatorChannelTargets,
} from "../../runtime/src/channels/operator/registry.js";
import {
  installOperatorChatBridge,
  type OperatorChatBridge,
  operatorRequestTurnInput,
} from "../../runtime/src/channels/operator/request-entries.js";
import {
  closeOrchestrationDb as closeDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../runtime/src/player-one-db/orchestration-store.js";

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
    expect(delivered[0].input.text).toContain(
      `The operator answered your question (operator request ${requestId}) in the Arc app.`,
    );
    expect(delivered[0].input.data).toMatchObject({
      event: "answered",
      uiMessage: "The operator answered in the Arc app",
    });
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

// T-7c41d2e9a8b3 (Frank, 28 Nov 2026): the operator's own answer, as `operator.respondToRequest` marks it from the
// connection (`answeredAsOperator`), starts the operator's turn in the asking chat. Only the answer that settled the
// question carries it; every other answer, and every other entry, carries no origin of its own, as before.
describe("the operator's own answer carries the operator's origin into the asking chat", () => {
  async function ask(): Promise<string> {
    const { requestId } = await askOperator({
      question: "ship the release?",
      source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
    });
    return requestId;
  }

  it("the answer that settles the question carries it, through the bridge's queued input too", async () => {
    install();
    const requestId = await ask();

    const result = await respondToOperatorRequest({
      requestId,
      answer: "yes",
      via: "arc-app",
      answeredAsOperator: true,
    });

    expect(result).toMatchObject({ ok: true, sourceHandled: true });
    expect(delivered).toHaveLength(1);
    expect(delivered[0].input).toMatchObject({ kind: "system", origin: "operator", data: { event: "answered" } });
    // What the gateway's bridge hands the session-input queue keeps it (`gateway/server.impl.ts`).
    expect(operatorRequestTurnInput(delivered[0].input)).toMatchObject({
      kind: "system",
      type: "operator-request",
      origin: "operator",
    });
  });

  it("an answer not marked as the operator's carries an explicit outside origin: a channel reply, a coding tool, the app without the mark", async () => {
    install();
    for (const via of ["telegram", "mcp", "in-app"]) {
      const requestId = await ask();
      await respondToOperatorRequest({ requestId, answer: "yes", via });
    }
    expect(delivered).toHaveLength(3);
    expect(delivered.map((one) => one.input.origin)).toEqual(["contact", "api", "api"]);
    expect(delivered.map((one) => operatorRequestTurnInput(one.input).origin)).toEqual(["contact", "api", "api"]);
  });

  it("a late second answer, marked as the operator's, delivers nothing: the first answer stands", async () => {
    install();
    const requestId = await ask();
    await respondToOperatorRequest({ requestId, answer: "yes", via: "telegram" });

    const second = await respondToOperatorRequest({
      requestId,
      answer: "yes",
      via: "arc-app",
      answeredAsOperator: true,
    });

    expect(second).toMatchObject({ ok: false, error: "already_answered" });
    expect(delivered).toHaveLength(1);
    expect(delivered[0].input.origin).toBe("contact");
  });

  it("an expired question, answered by the operator after its deadline, delivers no stamped answer", async () => {
    install();
    const { requestId } = await askOperator({
      question: "ship the release?",
      timeoutMs: 1,
      source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
    });
    await new Promise((resolve) => setTimeout(resolve, 5));

    const late = await respondToOperatorRequest({ requestId, answer: "yes", via: "arc-app", answeredAsOperator: true });

    expect(late).toMatchObject({ ok: false, error: "already_timed_out" });
    expect(delivered.filter((one) => one.input.origin === "operator")).toEqual([]);
  });

  it("an answer an agent passes on with operator_answer carries an explicit outside origin", async () => {
    const conversation = "agent:main:telegram:direct";
    setOperatorOutboundSender(async () => ({
      ok: true,
      messageId: "m-9",
      conversationId: "c-1",
      sessionKey: conversation,
    }));
    install();
    const requestId = await ask();

    await createOperatorAnswerTool(conversation, { senderIsOwner: true }).execute("id", { requestId, answer: "yes" });

    expect(delivered).toHaveLength(1);
    expect(delivered[0].input.origin).toBe("contact");
  });
});

type Edited = Parameters<NonNullable<OperatorChatBridge["editMessage"]>>[0];

describe("a settled question's messages say how it ended, where the channel can edit", () => {
  let edited: Edited[];
  let sends: number;

  beforeEach(() => {
    edited = [];
    sends = 0;
    configure({ telegram: [{ chat_id: "c-1" }], fakechan: [{ to: "c-2" }] }, { normal: ["telegram", "fakechan"] });
    setOperatorOutboundSender(async ({ channel }) => ({
      ok: true,
      messageId: `${channel}-m-${++sends}`,
      conversationId: channel === "telegram" ? "c-1" : "c-2",
      sessionKey: `agent:main:${channel}:direct`,
    }));
    install({
      editMessage: async (params) => {
        edited.push(params);
        return true;
      },
    });
  });

  it("answered in the app: every channel's message shows the answer, and the chat is told", async () => {
    const { requestId } = await askOperator({
      question: "ship the release?",
      source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
    });

    await respondToOperatorRequest({ requestId, answer: "yes, ship it", via: "in-app" });

    // The mark says the answer and, in the chat's own title, where it went.
    const settled = "ship the release?\n\n✅ yes, ship it\n↪ “Release checklist”";
    expect(edited).toEqual([
      { channel: "telegram", conversationId: "c-1", messageId: "telegram-m-1", text: settled },
      { channel: "fakechan", conversationId: "c-2", messageId: "fakechan-m-2", text: settled },
    ]);
    expect(delivered.map((turn) => turn.input.data.event)).toEqual(["answered"]);
  });

  it("expired: every message is marked, and the asking chat hears there was no answer", async () => {
    const { requestId } = await askOperator({
      question: "ship the release?",
      source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
      timeoutMs: 1,
    });
    await new Promise((resolve) => setTimeout(resolve, 5));

    expect(await timeoutPastDeadline()).toEqual({ timedOut: 1 });

    expect(edited.map((edit) => [edit.channel, edit.text])).toEqual([
      ["telegram", "ship the release?\n\n⌛"],
      ["fakechan", "ship the release?\n\n⌛"],
    ]);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({ sessionKey: ASKING_CHAT, input: { data: { event: "expired", requestId } } });
  });

  it("a notice is never rewritten: it was never a question", async () => {
    await notifyOperator({
      message: "the build is green",
      source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
    });
    expect(edited).toEqual([]);
  });

  it("an edit that fails leaves the answer standing", async () => {
    uninstall?.();
    install({
      editMessage: async () => {
        throw new Error("message too old to edit");
      },
    });
    const { requestId } = await askOperator({
      question: "ship the release?",
      source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
    });
    expect(await respondToOperatorRequest({ requestId, answer: "yes", via: "in-app" })).toMatchObject({
      ok: true,
      sourceHandled: true,
    });
  });
});

describe("a question's choices go out as buttons where the channel has them, as a list elsewhere", () => {
  it("renders per channel, from what each channel says it can do", async () => {
    configure({ telegram: [{ chat_id: "c-1" }], fakechan: [{ to: "c-2" }] }, { normal: ["telegram", "fakechan"] });
    const sent: Array<{ channel: string; text: string; interactive?: unknown }> = [];
    setOperatorOutboundSender(async ({ channel, text, interactive }) => {
      sent.push({ channel, text, ...(interactive ? { interactive } : {}) });
      return { ok: true, messageId: `${channel}-m`, conversationId: channel === "telegram" ? "c-1" : "c-2" };
    });
    install({ channelHasButtons: (channel) => channel === "telegram" });

    const { requestId } = await askOperator({
      question: "Ship the release?",
      options: ["Ship it", "Hold"],
      source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
    });

    const telegram = sent.find((entry) => entry.channel === "telegram")!;
    const fake = sent.find((entry) => entry.channel === "fakechan")!;
    expect(telegram.interactive).toEqual({
      blocks: [
        {
          type: "buttons",
          buttons: [
            { label: "Ship it", value: `opr:${requestId}:0` },
            { label: "Hold", value: `opr:${requestId}:1` },
            // Frank, 26 Nov 2026: the platform adds "Explain more" last, where there are buttons.
            { label: "Explain more", value: `opx:${requestId}` },
          ],
        },
      ],
    });
    expect(telegram.text).not.toContain("1. Ship it");
    expect(fake.interactive).toBeUndefined();
    expect(fake.text).toContain("Ship the release?\n\n1. Ship it\n2. Hold");
    expect(fake.text).not.toContain("Explain more");
  });

  it("keeps the choices on the request, and none on a notice", async () => {
    const { requestId } = await askOperator({
      question: "Ship the release?",
      options: ["Ship it", "Hold"],
      source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
    });
    const notice = await askOperator({
      question: "FYI",
      options: ["a", "b"],
      source: { kind: "agent", agentId: "main" },
      expectReply: false,
    });
    const { getOperatorRequest } = await import("../../runtime/src/channels/operator/registry.js");
    expect(getOperatorRequest(requestId)?.options).toEqual(["Ship it", "Hold"]);
    expect(getOperatorRequest(notice.requestId)?.options).toBeUndefined();
  });
});

describe("a channel conversation is told what is open, and can pass an answer on", () => {
  const CONVERSATION = "agent:main:telegram:direct";

  beforeEach(() => {
    let sends = 0;
    configure({ telegram: [{ chat_id: "c-1" }] }, { normal: ["telegram"] });
    setOperatorOutboundSender(async () => ({
      ok: true,
      messageId: `m-${++sends}`,
      conversationId: "c-1",
      sessionKey: CONVERSATION,
    }));
    install();
  });

  it("lists the open questions delivered there, with where each came from, and nothing elsewhere", async () => {
    const first = await askOperator({
      question: "Ship the release?",
      options: ["Ship it", "Hold"],
      source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
    });
    const second = await askOperator({
      question: "Which region?",
      source: { kind: "agent", agentId: "planner", sessionKey: "agent:planner:aa:9" },
    });
    await notifyOperator({ message: "FYI", source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT } });
    const answered = await askOperator({
      question: "Already done?",
      source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
    });
    await respondToOperatorRequest({ requestId: answered.requestId, answer: "yes", via: "in-app" });

    const section = renderOpenOperatorQuestionsSection(CONVERSATION);

    expect(section).toContain("## Open questions to the operator in this conversation");
    expect(section).toContain(
      `1. Request ${first.requestId}, from agent main's chat "Release checklist": "Ship the release?". Choices: Ship it / Hold.`,
    );
    expect(section).toContain(
      `2. Request ${second.requestId}, from agent planner's chat agent:planner:aa:9: "Which region?".`,
    );
    expect(section).not.toContain("FYI");
    expect(section).not.toContain(answered.requestId);
    expect(section).toContain("ask the operator which one they mean. Never guess");
    expect(renderOpenOperatorQuestionsSection("agent:main:aa:somewhere-else")).toBe("");
  });

  it("lists the choices as the operator saw them, the recommended one first", async () => {
    const { requestId } = await askOperator({
      question: "Ship the release?",
      options: ["Ship it", "Hold"],
      recommendation: "Hold",
      source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
    });

    expect(renderOpenOperatorQuestionsSection(CONVERSATION)).toContain(
      `1. Request ${requestId}, from agent main's chat "Release checklist": "Ship the release?". Choices: ✓ Hold / Ship it.`,
    );
  });

  it("operator_answer passes the answer to the chat that asked, choices included", async () => {
    const { requestId } = await askOperator({
      question: "Ship the release?",
      options: ["Ship it", "Hold"],
      source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
    });

    const result = JSON.parse(
      (await createOperatorAnswerTool(CONVERSATION, { senderIsOwner: true }).execute("id", { requestId, answer: "2" }))
        .content[0].text,
    );

    expect(result).toEqual({
      ok: true,
      requestId,
      answer: "Hold",
      passedTo: `agent main's chat "Release checklist"`,
    });
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({
      sessionKey: ASKING_CHAT,
      input: { data: { event: "answered", via: "telegram" } },
    });
    expect(renderOpenOperatorQuestionsSection(CONVERSATION)).toBe("");
  });

  it("operator_answer refuses a question that was never delivered into the calling chat", async () => {
    const { requestId } = await askOperator({
      question: "Ship the release?",
      source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
    });

    const result = JSON.parse(
      (
        await createOperatorAnswerTool("agent:main:aa:not-the-channel", { senderIsOwner: true }).execute("id", {
          requestId,
          answer: "yes",
        })
      ).content[0].text,
    );

    expect(result).toEqual({ ok: false, error: "not_delivered_here" });
    expect(delivered).toEqual([]);
  });
});
