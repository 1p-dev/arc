/**
 * Unit tests for the operator-channel registry.
 *
 * Uses an in-memory SQLite via setDbPathForTests. Injects stub outbound
 * sender, config reader, and source callbacks so the tests don't depend on
 * Player One's runtime.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import { setOrchestrationDbPathForTests as setDbPathForTests, closeOrchestrationDb as closeDb, getOrchestrationDb as getDb } from "../../runtime/src/player-one-db/orchestration-store.js";
import {
  askOperator,
  claimOperatorRequestAction,
  respondToOperatorRequest,
  cancelOperatorRequest,
  cancelPromptsForFlowRun,
  getOperatorRequest,
  getOperatorRequestByToken,
  listOperatorRequests,
  timeoutPastDeadline,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  registerOperatorSourceCallback,
  formatForChannel,
  findLatestPendingForChannelTarget,
  findPendingOperatorRequestForReply,
  findSolePendingForChannelTarget,
  finaliseOperatorRequestAction,
  notifyOpenChat,
  notifySiteAssist,
  recordOperatorRequestDelivery,
  releaseOperatorRequestAction,
  setOpenChatAgentExistsReaderForTests,
  updateOperatorQuestionText,
  type OperatorConfig,
} from "../../runtime/src/channels/operator/registry.js";
import { createConversationReplyAdapter } from "../../runtime/src/channels/operator/adapters/conversation.js";
import { installOperatorChatBridge } from "../../runtime/src/channels/operator/request-entries.js";

let tmpDb: string;
let uninstallBridge: () => void;

/**
 * What each channel declares, as the gateway reads it from the plugin: its
 * outbound's `chunkerMode` and `capabilities.reply`. Formatting follows these
 * declarations, never the channel's name.
 */
const DECLARED: Record<string, { markdown: boolean; nativeReply: boolean }> = {
  telegram: { markdown: true, nativeReply: true },
  whatsapp: { markdown: false, nativeReply: true },
  slack: { markdown: false, nativeReply: true },
  discord: { markdown: false, nativeReply: true },
  signal: { markdown: false, nativeReply: false },
};

function installDeclaredFormatting(
  declared: Record<string, { markdown: boolean; nativeReply: boolean }> = DECLARED,
): () => void {
  return installOperatorChatBridge({
    appendPassive: async () => {},
    deliverTurn: async () => {},
    chatTitle: () => undefined,
    channelFormatting: (channel) => declared[channel],
  });
}

beforeEach(() => {
  const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "operator-channel-"));
  tmpDb = nodePath.join(dir, "test.db");
  setDbPathForTests(tmpDb);
  uninstallBridge = installDeclaredFormatting();
});

afterEach(() => {
  uninstallBridge();
  closeDb();
  setDbPathForTests(null);
  setOperatorConfigReader(null);
  setOperatorOutboundSender(null);
  setOpenChatAgentExistsReaderForTests(null);
  try {
    nodeFs.rmSync(nodePath.dirname(tmpDb), { recursive: true, force: true });
  } catch { /* ignore */ }
});

function configureOperator(channels: Record<string, Record<string, string>>, routing: OperatorConfig["routing"] = {}): void {
  // Tests use a single target per channel -- wrap into the canonical array form.
  const normalised: Record<string, Record<string, string>[]> = {};
  for (const [id, target] of Object.entries(channels)) {
    normalised[id] = [target];
  }
  setOperatorConfigReader(() => ({ channels: normalised, routing }));
}

describe("operator-channel: formatForChannel", () => {
  it("normalises escaped newlines to real newlines", () => {
    const input = "line one\\nline two\\n\\nline three";
    expect(formatForChannel(input, "telegram")).toBe("line one\nline two\n\nline three");
  });

  it("leaves markdown intact where the channel declares it sends markdown (telegram), and in-app", () => {
    const input = "Email from **Frank** asks `foo`. See [link](https://x.com)";
    // Telegram's outbound declares chunkerMode "markdown": it converts
    // markdown to HTML via parse_mode, so bold/italic/code/links come free.
    expect(formatForChannel(input, "telegram")).toBe(input);
    // In-app: React layer renders markdown.
    expect(formatForChannel(input, "in-app")).toBe(input);
  });

  it("follows the declaration, not the name", () => {
    const input = "Email from **Frank** asks `foo`.";
    uninstallBridge();
    uninstallBridge = installDeclaredFormatting({
      telegram: { markdown: false, nativeReply: true },
      fakechan: { markdown: true, nativeReply: true },
    });
    expect(formatForChannel(input, "telegram")).toBe("Email from Frank asks foo.");
    expect(formatForChannel(input, "fakechan")).toBe(input);
    // A channel nothing is known about gets plain text.
    expect(formatForChannel(input, "unknownchan")).toBe("Email from Frank asks foo.");
  });

  it("strips markdown for channels that declare plain text (slack, whatsapp, etc.)", () => {
    const input = "Email from **Frank** asks `foo`. See [link](https://x.com)";
    expect(formatForChannel(input, "slack"))
      .toBe("Email from Frank asks foo. See link (https://x.com)");
    expect(formatForChannel(input, "whatsapp"))
      .toBe("Email from Frank asks foo. See link (https://x.com)");
    expect(formatForChannel(input, "discord"))
      .toBe("Email from Frank asks foo. See link (https://x.com)");
  });

  it("normalises newlines even for in-app", () => {
    const input = "one\\ntwo";
    expect(formatForChannel(input, "in-app")).toBe("one\ntwo");
  });

  it("collapses 3+ consecutive newlines to a double newline", () => {
    expect(formatForChannel("a\\n\\n\\n\\nb", "telegram")).toBe("a\n\nb");
  });

  it("handles fenced code blocks by keeping the body (non-native channel)", () => {
    const input = "Run this:\\n```\\nls -la\\n```";
    // Slack strips the fence but keeps the body.
    expect(formatForChannel(input, "slack")).toBe("Run this:\nls -la");
  });

  it("preserves fenced code blocks on markdown-native channels", () => {
    const input = "Run this:\\n```\\nls -la\\n```";
    expect(formatForChannel(input, "telegram"))
      .toBe("Run this:\n```\nls -la\n```");
  });
});

describe("operator-channel: a question's reply mark on external channels", () => {
  // The runtime writes no words on a question (operator ruling, 2026-09-16:
  // no English runtime text). It used to append "Reply here to answer. To
  // answer an older prompt specifically, use your channel's Reply feature on
  // that message." to every question on a hard-coded list of channels. Now a
  // symbol, and only where the channel declares a native reply.
  const MARK = "\u21A9\uFE0E";

  function sentTexts(): Record<string, string> {
    const byChannel: Record<string, string> = {};
    setOperatorOutboundSender(async ({ channel, text }) => {
      byChannel[channel] = text;
      return { ok: true };
    });
    return byChannel;
  }

  it("puts the mark, and no words, on a question where the channel declares a native reply", async () => {
    configureOperator({ telegram: { chat_id: "5551212" } }, { default: ["telegram"] });
    const byChannel = sentTexts();

    await askOperator({ question: "approve?", source: { kind: "agent", agentId: "main" } });

    expect(byChannel.telegram).toBe(`approve?\n\n${MARK}`);
    expect(byChannel.telegram).not.toContain("Reply here");
    expect(byChannel.telegram).not.toContain("—");
  });

  it("puts it on every channel that declares a native reply, and on none that does not", async () => {
    configureOperator(
      {
        telegram: { chat_id: "5551212" },
        whatsapp: { jid: "5551212@c.us" }, // pii-ok: a made-up WhatsApp jid
        slack: { user_id: "U123" },
        signal: { to: "+15551212" },
      },
      { default: ["telegram", "whatsapp", "slack", "signal"] },
    );
    const byChannel = sentTexts();

    await askOperator({ question: "approve?", source: { kind: "agent", agentId: "main" } });

    expect(byChannel.telegram).toBe(`approve?\n\n${MARK}`);
    expect(byChannel.whatsapp).toBe(`approve?\n\n${MARK}`);
    expect(byChannel.slack).toBe(`approve?\n\n${MARK}`);
    // Signal declares no native reply: a Reply there would not reach the chat that asked.
    expect(byChannel.signal).toBe("approve?");
  });

  it("leaves a notice unmarked: it waits for nothing", async () => {
    configureOperator({ telegram: { chat_id: "5551212" } }, { default: ["telegram"] });
    const byChannel = sentTexts();

    await askOperator({
      question: "Daily report uploaded.",
      source: { kind: "agent", agentId: "main" },
      expectReply: false,
    });

    expect(byChannel.telegram).toBe("Daily report uploaded.");
  });

  it("leaves a question with buttons unmarked: the buttons already ask", async () => {
    configureOperator({ telegram: { chat_id: "5551212" } }, { default: ["telegram"] });
    uninstallBridge();
    uninstallBridge = installOperatorChatBridge({
      appendPassive: async () => {},
      deliverTurn: async () => {},
      chatTitle: () => undefined,
      channelFormatting: (channel) => DECLARED[channel],
      channelHasButtons: () => true,
    });
    const byChannel = sentTexts();

    await askOperator({
      question: "ship it?",
      options: ["Yes", "No"],
      source: { kind: "agent", agentId: "main" },
    });

    expect(byChannel.telegram).toBe("ship it?");
  });

  it("does not send anything for in-app only", async () => {
    // In-app is mirrored in the DB, not pushed through the outbound path.
    configureOperator({}, { default: [] });
    let sentText: string | null = null;
    setOperatorOutboundSender(async ({ text }) => {
      sentText = text;
      return { ok: true };
    });

    await askOperator({ question: "approve?", source: { kind: "agent", agentId: "main" } });

    expect(sentText).toBeNull();
  });
});

// Frank, 26 Nov 2026: channels get the full card, and a written `\n` is a line break wherever the question is read.
describe("operator-channel: what a question says on a channel, and as filed", () => {
  const SOURCE = { kind: "agent", agentId: "main" } as const;

  /** Signal declares neither markdown, a native reply nor buttons: the text arrives as composed. */
  function sentToSignal(): string[] {
    configureOperator({ signal: { to: "+15551212" } }, { default: ["signal"] });
    const sent: string[] = [];
    setOperatorOutboundSender(async ({ text }) => {
      sent.push(text);
      return { ok: true, messageId: `m-${sent.length}`, conversationId: "+15551212" };
    });
    return sent;
  }

  it("sends the question, a blank line, then its context", async () => {
    const sent = sentToSignal();
    await askOperator({ question: "Ship it?", context: "The tests pass. With no answer I hold.", source: SOURCE });
    expect(sent).toEqual(["Ship it?\n\nThe tests pass. With no answer I hold."]);
  });

  it("sends the question alone when it has no context", async () => {
    const sent = sentToSignal();
    await askOperator({ question: "Ship it?", source: SOURCE });
    await askOperator({ question: "Ship it now?", context: "   ", source: SOURCE });
    expect(sent).toEqual(["Ship it?", "Ship it now?"]);
  });

  it("puts the choices after the context, the recommended one first", async () => {
    const sent = sentToSignal();
    await askOperator({
      question: "Ship it?",
      context: "The tests pass.",
      options: ["Ship", "Hold"],
      recommendation: "hold",
      source: SOURCE,
    });
    expect(sent).toEqual(["Ship it?\n\nThe tests pass.\n\n1. ✓ Hold\n2. Ship"]);
  });

  it("files a written \\n as a real line break in the question, its context and its recommendation", async () => {
    const sent = sentToSignal();
    const { requestId } = await askOperator({
      question: "Ship it?\\nIt is green.",
      context: "Line one\\nLine two",
      recommendation: "Ship\\nnow",
      source: SOURCE,
    });
    expect(getOperatorRequest(requestId)).toMatchObject({
      question: "Ship it?\nIt is green.",
      context: "Line one\nLine two",
      recommendation: "Ship\nnow",
    });
    expect(listOperatorRequests({ status: "pending" })[0]).toMatchObject({ question: "Ship it?\nIt is green." });
    expect(sent[0]).toBe("Ship it?\nIt is green.\n\nLine one\nLine two\n\n1. ✓ Ship\nnow");

    // And when its text is changed.
    updateOperatorQuestionText({ requestId, question: "Ship 4.0.39?\\nIt is green.", context: "Still\\ngreen" });
    expect(getOperatorRequest(requestId)).toMatchObject({ question: "Ship 4.0.39?\nIt is green.", context: "Still\ngreen" });
  });

  it("keeps the context when a delivered copy is settled", async () => {
    uninstallBridge();
    const edits: string[] = [];
    uninstallBridge = installOperatorChatBridge({
      appendPassive: async () => {},
      deliverTurn: async () => {},
      chatTitle: () => undefined,
      channelFormatting: (channel) => DECLARED[channel],
      editMessage: async ({ text }) => {
        edits.push(text);
        return true;
      },
    });
    sentToSignal();
    const { requestId } = await askOperator({ question: "Ship it?", context: "The tests pass.", source: SOURCE });

    await respondToOperatorRequest({ requestId, answer: "yes", via: "in-app" });

    expect(edits).toEqual(["Ship it?\n\nThe tests pass.\n\n✅ yes"]);
  });
});

describe("operator-channel: findLatestPendingForChannelTarget (plain-reply fallback)", () => {
  beforeEach(() => {
    setOperatorOutboundSender(async () => ({ ok: true }));
  });

  it("returns the pending request for a configured channel+target", async () => {
    configureOperator({ telegram: { chat_id: "5551212" } }, { default: ["telegram"] });
    const { requestId } = await askOperator({
      question: "approve?",
      source: { kind: "agent", agentId: "main" },
    });

    const found = findLatestPendingForChannelTarget({
      channel: "telegram",
      conversationId: "5551212",
    });
    expect(found?.id).toBe(requestId);
  });

  it("returns null when conversationId does not match any configured target", async () => {
    configureOperator({ telegram: { chat_id: "5551212" } }, { default: ["telegram"] });
    await askOperator({
      question: "approve?",
      source: { kind: "agent", agentId: "main" },
    });

    const found = findLatestPendingForChannelTarget({
      channel: "telegram",
      conversationId: "9999999",
    });
    expect(found).toBeNull();
  });

  it("returns null when the channel is not configured at all", async () => {
    configureOperator({ telegram: { chat_id: "5551212" } }, { default: ["telegram"] });
    await askOperator({
      question: "approve?",
      source: { kind: "agent", agentId: "main" },
    });

    const found = findLatestPendingForChannelTarget({
      channel: "whatsapp",
      conversationId: "5551212",
    });
    expect(found).toBeNull();
  });

  it("returns the MOST RECENT pending request when multiple match", async () => {
    // This is the key semantic: the operator just saw prompt B on their
    // screen (it was the last one we sent). A plain reply resolves B, not A.
    configureOperator({ telegram: { chat_id: "5551212" } }, { default: ["telegram"] });
    await askOperator({
      question: "approve A?",
      source: { kind: "agent", agentId: "main" },
    });
    // Ensure B is chronologically later (askOperator uses Date.now()).
    await new Promise((r) => setTimeout(r, 5));
    const { requestId: bId } = await askOperator({
      question: "approve B?",
      source: { kind: "agent", agentId: "main" },
    });

    const found = findLatestPendingForChannelTarget({
      channel: "telegram",
      conversationId: "5551212",
    });
    expect(found?.id).toBe(bId);
  });

  it("ignores already-answered requests and falls back to the next-latest pending", async () => {
    configureOperator({ telegram: { chat_id: "5551212" } }, { default: ["telegram"] });
    const { requestId: aId } = await askOperator({
      question: "approve A?",
      source: { kind: "agent", agentId: "main" },
    });
    await new Promise((r) => setTimeout(r, 5));
    const { requestId: bId } = await askOperator({
      question: "approve B?",
      source: { kind: "agent", agentId: "main" },
    });

    // Answer the latest; the fallback must now pick the earlier one.
    await respondToOperatorRequest({
      requestId: bId,
      answer: "yes",
      via: "in-app",
    });

    const found = findLatestPendingForChannelTarget({
      channel: "telegram",
      conversationId: "5551212",
    });
    expect(found?.id).toBe(aId);
  });

  it("respects maxAgeMs -- old requests do not match", async () => {
    configureOperator({ telegram: { chat_id: "5551212" } }, { default: ["telegram"] });
    await askOperator({
      question: "approve?",
      source: { kind: "agent", agentId: "main" },
    });

    // Age cutoff of 0 means nothing within "last 0ms" -- no match.
    const found = findLatestPendingForChannelTarget({
      channel: "telegram",
      conversationId: "5551212",
      maxAgeMs: 0,
    });
    expect(found).toBeNull();
  });

  it("normalises escaped newlines but keeps markdown on telegram", () => {
    // The LLM writes JSON-escaped text with markdown. Telegram's send
    // function renders markdown via parse_mode: HTML, so we pass markdown
    // through -- but escaped-newline sequences still need to be real
    // newlines or Telegram will show them literally.
    const input = 'Email from Frank:\\n\\n1. **Explain flows** — walkthrough\\n2. **Email sam** — external action';
    const got = formatForChannel(input, "telegram");
    expect(got).not.toContain("\\n");
    expect(got).toContain("**"); // kept for Telegram's HTML renderer
    expect(got).toBe("Email from Frank:\n\n1. **Explain flows** — walkthrough\n2. **Email sam** — external action");
  });
});

describe("operator-channel: safe reply correlation", () => {
  it("finds a provider-native reply by its exact delivered message", async () => {
    configureOperator({ telegram: { chat_id: "5551212", account: "main" } }, {
      default: ["telegram"],
    });
    const { requestId } = await askOperator({
      question: "approve?",
      source: { kind: "agent", agentId: "main" },
    });
    recordOperatorRequestDelivery({
      requestId,
      channel: "telegram",
      accountId: "main",
      conversationId: "5551212",
      messageId: "outbound-42",
    });

    expect(
      findPendingOperatorRequestForReply({
        channel: "telegram",
        accountId: "main",
        conversationId: "5551212",
        replyToMessageId: "outbound-42",
      })?.id,
    ).toBe(requestId);
    expect(
      findPendingOperatorRequestForReply({
        channel: "telegram",
        accountId: "main",
        conversationId: "5551212",
        replyToMessageId: "another-message",
      }),
    ).toBeNull();
  });

  it("returns a plain-reply candidate only when exactly one request is pending", async () => {
    let message = 0;
    setOperatorOutboundSender(async ({ target }) => ({
      ok: true,
      messageId: `outbound-${++message}`,
      accountId: target.account,
      conversationId: target.chat_id,
    }));
    configureOperator({ telegram: { chat_id: "5551212", account: "main" } }, {
      default: ["telegram"],
    });
    const first = await askOperator({
      question: "approve A?",
      source: { kind: "agent", agentId: "main" },
    });

    expect(
      findSolePendingForChannelTarget({
        channel: "telegram",
        accountId: "main",
        conversationId: "5551212",
      })?.id,
    ).toBe(first.requestId);

    await askOperator({
      question: "approve B?",
      source: { kind: "agent", agentId: "main" },
    });
    expect(
      findSolePendingForChannelTarget({
        channel: "telegram",
        accountId: "main",
        conversationId: "5551212",
      }),
    ).toBeNull();
  });

  it("rejects a configured conversation reached through the wrong account", async () => {
    setOperatorOutboundSender(async ({ target }) => ({
      ok: true,
      messageId: "outbound-1",
      accountId: target.account,
      conversationId: target.chat_id,
    }));
    configureOperator({ telegram: { chat_id: "5551212", account: "main" } }, {
      default: ["telegram"],
    });
    await askOperator({
      question: "approve?",
      source: { kind: "agent", agentId: "main" },
    });

    expect(
      findSolePendingForChannelTarget({
        channel: "telegram",
        accountId: "other",
        conversationId: "5551212",
      }),
    ).toBeNull();
  });

  it("isolates plain-reply candidates by delivered conversation", async () => {
    let message = 0;
    setOperatorOutboundSender(async ({ target }) => ({
      ok: true,
      messageId: `outbound-${++message}`,
      accountId: target.account,
      conversationId: target.chat_id,
    }));
    configureOperator({ telegram: { chat_id: "111", account: "main" } }, {
      default: ["telegram"],
    });
    const first = await askOperator({
      question: "approve first?",
      source: { kind: "agent", agentId: "main" },
    });
    configureOperator({ telegram: { chat_id: "222", account: "main" } }, {
      default: ["telegram"],
    });
    const second = await askOperator({
      question: "approve second?",
      source: { kind: "agent", agentId: "main" },
    });
    setOperatorConfigReader(() => ({
      channels: {
        telegram: [
          { chat_id: "111", account: "main" },
          { chat_id: "222", account: "main" },
        ],
      },
      routing: { default: ["telegram"] },
    }));

    expect(
      findSolePendingForChannelTarget({
        channel: "telegram",
        accountId: "main",
        conversationId: "111",
      })?.id,
    ).toBe(first.requestId);
    expect(
      findSolePendingForChannelTarget({
        channel: "telegram",
        accountId: "main",
        conversationId: "222",
      })?.id,
    ).toBe(second.requestId);
    expect(
      findSolePendingForChannelTarget({
        channel: "telegram",
        accountId: "main",
        conversationId: "333",
      }),
    ).toBeNull();
  });

  it("applies the same sole-reply observation to WhatsApp conversations", async () => {
    setOperatorOutboundSender(async ({ target }) => ({
      ok: true,
      messageId: "outbound-1",
      conversationId: target.jid,
    }));
    configureOperator({ whatsapp: { jid: "447700900123@s.whatsapp.net" } }, {
      default: ["whatsapp"],
    });
    const request = await askOperator({
      question: "continue?",
      source: { kind: "agent", agentId: "main" },
    });

    const result = await createConversationReplyAdapter({ channel: "whatsapp" }).onInbound({
      channel: "whatsapp",
      conversationId: "447700900123@s.whatsapp.net",
      senderId: "447700900123@s.whatsapp.net",
      content: "yes",
    });

    expect(result).toEqual({
      matched: true,
      requestId: request.requestId,
      answer: "yes",
      senderRef: "447700900123@s.whatsapp.net",
    });
  });
});

describe("operator-channel: askOperator + in-app mirroring", () => {
  it("always includes in-app in the notified channel list", async () => {
    configureOperator({}, { default: [] });
    const result = await askOperator({
      question: "approve?",
      source: { kind: "agent", agentId: "test" },
    });
    expect(result.notifiedChannels).toContain("in-app");
  });

  it("fans out to external channels via the sender", async () => {
    const sent: Array<{ channel: string; text: string; target: Record<string, string> }> = [];
    setOperatorOutboundSender(async ({ channel, target, text }) => {
      sent.push({ channel, target, text });
      return { ok: true };
    });
    configureOperator(
      { telegram: { chat_id: "123" } },
      { default: ["telegram"] },
    );

    const result = await askOperator({
      question: "ship it?",
      source: { kind: "flow", runId: "r1", dispatchId: "d1", stepName: "s1" },
    });

    expect(result.notifiedChannels).toContain("telegram");
    expect(result.notifiedChannels).toContain("in-app");
    expect(sent).toHaveLength(1);
    expect(sent[0].channel).toBe("telegram");
    expect(sent[0].target).toEqual({ chat_id: "123" });
    expect(sent[0].text).toContain("ship it?");
    expect(sent[0].text).toBe("ship it?\n\n\u21A9\uFE0E");
  });

  it("skips a routed channel that has no configured target without error (N-07)", async () => {
    configureOperator({}, { default: ["telegram"] });
    const result = await askOperator({
      question: "hi",
      source: { kind: "agent", agentId: "test" },
    });
    expect(result.failedChannels).toEqual([]);
    expect(result.notifiedChannels).toEqual(["in-app"]);
  });

  it("fans out to every target on a channel that has multiple", async () => {
    const sent: Array<{ channel: string; target: Record<string, string> }> = [];
    setOperatorOutboundSender(async ({ channel, target }) => {
      sent.push({ channel, target });
      return { ok: true };
    });
    // Two Telegram targets, one labelled. Route to telegram only.
    setOperatorConfigReader(() => ({
      channels: {
        telegram: [
          { chat_id: "111", label: "personal" },
          { chat_id: "222", label: "work" },
        ],
      },
      routing: { default: ["telegram"] },
    }));

    const result = await askOperator({
      question: "multi",
      source: { kind: "agent", agentId: "test" },
    });

    expect(sent).toHaveLength(2);
    expect(sent.map((s) => s.target.chat_id).sort()).toEqual(["111", "222"]);
    expect(result.notifiedChannels).toContain("telegram");
    expect(result.failedChannels).toEqual([]);
  });

  it("records per-target failures with their label", async () => {
    const sent: Array<{ target: Record<string, string> }> = [];
    setOperatorOutboundSender(async ({ target }) => {
      sent.push({ target });
      if (target.chat_id === "222") return { ok: false, error: "bad_chat_id" };
      return { ok: true };
    });
    setOperatorConfigReader(() => ({
      channels: {
        telegram: [
          { chat_id: "111", label: "personal" },
          { chat_id: "222", label: "work" },
        ],
      },
      routing: { default: ["telegram"] },
    }));

    const result = await askOperator({
      question: "partial-fail",
      source: { kind: "agent", agentId: "test" },
    });

    // One target ok -> channel is notified. The bad one is in failed list.
    expect(result.notifiedChannels).toContain("telegram");
    expect(result.failedChannels).toEqual([
      { channel: "telegram[work]", error: "bad_chat_id" },
    ]);
  });

  it("uses the urgency-tier routing when set", async () => {
    configureOperator({}, { default: ["in-app"], critical: ["in-app"] });
    const result = await askOperator({
      question: "URGENT",
      urgency: "critical",
      reason: "Legacy critical alias routes via critical tier.",
      source: { kind: "agent", agentId: "test" },
    });
    expect(result.notifiedChannels).toContain("in-app");
  });
});

describe("operator-channel: reply routing + source callbacks", () => {
  it("fires the source-specific callback when respondToOperatorRequest is called", async () => {
    configureOperator({}, {});
    const seen: Array<{ source: unknown; answer?: string }> = [];
    registerOperatorSourceCallback("flow", async (source, request) => {
      seen.push({ source, answer: request.answer });
      return { handled: true };
    });

    const { requestId } = await askOperator({
      question: "approve?",
      source: { kind: "flow", runId: "r1", dispatchId: "d1", stepName: "s1" },
    });

    const result = await respondToOperatorRequest({
      requestId,
      answer: "yes",
      via: "in-app",
    });

    expect(result.ok).toBe(true);
    expect(result.sourceHandled).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0].answer).toBe("yes");

    const after = getOperatorRequest(requestId);
    expect(after?.status).toBe("answered");
    expect(after?.answer).toBe("yes");
    expect(after?.answeredVia).toBe("in-app");
  });

  it("routes by token when no requestId is provided", async () => {
    configureOperator({}, {});
    const { token } = await askOperator({
      question: "approve?",
      source: { kind: "agent", agentId: "test" },
    });
    const result = await respondToOperatorRequest({
      token,
      answer: "ok",
      via: "telegram",
    });
    expect(result.ok).toBe(true);
    const looked = getOperatorRequestByToken(token);
    expect(looked?.answer).toBe("ok");
  });

  it("rejects double-answer", async () => {
    configureOperator({}, {});
    const { requestId } = await askOperator({
      question: "approve?",
      source: { kind: "agent", agentId: "test" },
    });
    await respondToOperatorRequest({ requestId, answer: "yes", via: "in-app" });
    const second = await respondToOperatorRequest({ requestId, answer: "no", via: "in-app" });
    expect(second.ok).toBe(false);
    expect(second.error).toBe("already_answered");
  });
});

describe("operator-channel: cancel + timeout", () => {
  it("cancels a pending request", async () => {
    configureOperator({}, {});
    const { requestId } = await askOperator({
      question: "cancel me",
      source: { kind: "agent", agentId: "test" },
    });
    const result = await cancelOperatorRequest({ requestId, reason: "test_cancel" });
    expect(result.ok).toBe(true);
    const after = getOperatorRequest(requestId);
    expect(after?.status).toBe("cancelled");
    expect(after?.cancelReason).toBe("test_cancel");
  });

  it("cancelPromptsForFlowRun cancels only matching-run requests", async () => {
    configureOperator({}, {});
    const a = await askOperator({
      question: "a",
      source: { kind: "flow", runId: "R1", dispatchId: "d", stepName: "s" },
    });
    const b = await askOperator({
      question: "b",
      source: { kind: "flow", runId: "R2", dispatchId: "d", stepName: "s" },
    });
    const c = await askOperator({
      question: "c",
      source: { kind: "agent", agentId: "x" },
    });

    const result = await cancelPromptsForFlowRun("R1", "run_cancelled");
    expect(result.cancelled).toBe(1);
    expect(getOperatorRequest(a.requestId)?.status).toBe("cancelled");
    expect(getOperatorRequest(b.requestId)?.status).toBe("pending");
    expect(getOperatorRequest(c.requestId)?.status).toBe("pending");
  });

  it("timeoutPastDeadline marks expired pending requests as timed_out", async () => {
    configureOperator({}, {});
    const { requestId } = await askOperator({
      question: "quick",
      source: { kind: "agent", agentId: "test" },
      timeoutMs: 1,
    });
    await new Promise((r) => setTimeout(r, 10));
    const result = await timeoutPastDeadline();
    expect(result.timedOut).toBeGreaterThanOrEqual(1);
    const after = getOperatorRequest(requestId);
    expect(after?.status).toBe("timed_out");
  });

  it("does not expire a request that has no deadline", async () => {
    configureOperator({}, {});
    const { requestId } = await askOperator({
      question: "forever",
      source: { kind: "agent", agentId: "test" },
    });
    const result = await timeoutPastDeadline();
    expect(result.timedOut).toBe(0);
    expect(getOperatorRequest(requestId)?.status).toBe("pending");
  });
});

describe("operator-channel: deduplicated Site Assist notifications", () => {
  it("keeps one pending notification and re-arms after dismissal", async () => {
    configureOperator({}, {});
    const params = {
      message: "Passthrough has no valid model.",
      prompt: "Fix passthrough model routing now.",
      buttonLabel: "Fix with Arc",
      dedupeKey: "system:passthrough-missing-model",
    };

    const first = await notifySiteAssist(params);
    const duplicate = await notifySiteAssist(params);

    expect(duplicate).toMatchObject({
      requestId: first.requestId,
      token: first.token, // secret-scan-ok: generated test value
      deduplicated: true,
    });
    expect(listOperatorRequests({ status: "pending" })).toHaveLength(1);
    expect(getOperatorRequest(first.requestId)?.action).toEqual({
      kind: "site_assist",
      prompt: params.prompt,
      label: params.buttonLabel,
    });

    await cancelOperatorRequest({ requestId: first.requestId, reason: "opened_site_assist" });
    const rearmed = await notifySiteAssist(params);

    expect(rearmed.requestId).not.toBe(first.requestId);
    expect(rearmed.deduplicated).toBe(false);
    expect(listOperatorRequests({ status: "pending" })).toHaveLength(1);
  });
});

describe("operator-channel: in-app action claims", () => {
  it("allows only one concurrent claimant and keeps lease tokens private", async () => {
    const { requestId } = await notifySiteAssist({ prompt: "Repair this issue." });

    const results = await Promise.all([
      Promise.resolve().then(() => claimOperatorRequestAction({ requestId })),
      Promise.resolve().then(() => claimOperatorRequestAction({ requestId })),
    ]);

    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => !result.ok)).toEqual([
      expect.objectContaining({ ok: false, error: "action_already_claimed" }),
    ]);
    expect(getOperatorRequest(requestId)).not.toHaveProperty("actionClaimToken");
    expect(listOperatorRequests({ status: "pending" })[0]).not.toHaveProperty(
      "actionClaimToken",
    );
  });

  it("releases a failed setup so another browser can retry", async () => {
    const { requestId } = await notifySiteAssist({ prompt: "Repair this issue." });
    const first = claimOperatorRequestAction({ requestId });
    if (!first.ok) throw new Error(first.error);

    expect(
      releaseOperatorRequestAction({
        requestId,
        claimToken: first.claim.claimToken, // secret-scan-ok -- generated action lease
      }),
    ).toEqual({ ok: true });

    const retry = claimOperatorRequestAction({ requestId });
    expect(retry.ok).toBe(true);
    if (!retry.ok) throw new Error(retry.error);
    expect(retry.claim.claimToken).not.toBe(first.claim.claimToken);
  });

  it("recovers a stale lease without allowing its former owner to finalise", async () => {
    const { requestId } = await notifySiteAssist({ prompt: "Repair this issue." });
    const first = claimOperatorRequestAction({ requestId });
    if (!first.ok) throw new Error(first.error);
    getDb().prepare(
      "UPDATE operator_requests SET actionClaimExpiresAt = ? WHERE id = ?",
    ).run("2000-01-01T00:00:00.000Z", requestId);

    const recovered = claimOperatorRequestAction({ requestId });
    expect(recovered.ok).toBe(true);
    if (!recovered.ok) throw new Error(recovered.error);
    expect(recovered.claim.claimToken).not.toBe(first.claim.claimToken);
    await expect(
      finaliseOperatorRequestAction({
        requestId,
        claimToken: first.claim.claimToken, // secret-scan-ok -- generated action lease
      }),
    ).resolves.toEqual({ ok: false, error: "claim_lost" });
  });

  it("finalises once and treats a response retry as idempotent", async () => {
    const { requestId } = await notifySiteAssist({ prompt: "Repair this issue." });
    const claimed = claimOperatorRequestAction({ requestId });
    if (!claimed.ok) throw new Error(claimed.error);
    const params = { requestId, claimToken: claimed.claim.claimToken }; // secret-scan-ok -- generated action lease

    await expect(finaliseOperatorRequestAction(params)).resolves.toEqual({ ok: true });
    expect(getOperatorRequest(requestId)).toMatchObject({
      status: "cancelled",
      cancelReason: "action_opened",
    });
    await expect(finaliseOperatorRequestAction(params)).resolves.toEqual({
      ok: true,
      idempotent: true,
    });
    expect(claimOperatorRequestAction({ requestId })).toEqual({
      ok: false,
      error: "not_pending",
    });
  });
});

describe("operator-channel: queries", () => {
  it("listOperatorRequests filters by status", async () => {
    configureOperator({}, {});
    const a = await askOperator({ question: "a", source: { kind: "agent", agentId: "x" } });
    await askOperator({ question: "b", source: { kind: "agent", agentId: "x" } });
    await respondToOperatorRequest({ requestId: a.requestId, answer: "ok", via: "in-app" });

    const pending = listOperatorRequests({ status: "pending" });
    const answered = listOperatorRequests({ status: "answered" });
    const all = listOperatorRequests({});

    expect(pending).toHaveLength(1);
    expect(answered).toHaveLength(1);
    expect(all).toHaveLength(2);
  });
});

describe("operator-channel: notifyOpenChat agent validation (#477)", () => {
  it("refuses to mint a notification for an unknown agent id", async () => {
    setOpenChatAgentExistsReaderForTests(() => false);

    await expect(
      notifyOpenChat({ prompt: "Say pong.", agentId: "ghost" }),
    ).rejects.toThrow(/unknown agent id "ghost"/);
    expect(listOperatorRequests({ status: "pending" })).toHaveLength(0);
  });

  it("mints normally for a registered agent id", async () => {
    setOpenChatAgentExistsReaderForTests((agentId) => agentId === "helper");

    const result = await notifyOpenChat({ prompt: "Say pong.", agentId: "helper" });
    expect(result.requestId).toBeTruthy();
    expect(listOperatorRequests({ status: "pending" })).toHaveLength(1);
  });

  it("never roster-checks the default agent", async () => {
    // Omitted agentId and the literal "main" both mean the default agent,
    // which the runtime accepts implicitly -- a transiently unreadable roster
    // must not block default-agent nudges.
    setOpenChatAgentExistsReaderForTests(() => false);

    const omitted = await notifyOpenChat({ prompt: "Say pong." });
    const literal = await notifyOpenChat({ prompt: "Say pong again.", agentId: "main" });
    expect(omitted.requestId).toBeTruthy();
    expect(literal.requestId).toBeTruthy();
    expect(listOperatorRequests({ status: "pending" })).toHaveLength(2);
  });
});
