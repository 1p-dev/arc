/** Unit tests for Telegram operator-reply correlation without chat ownership. */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { closeDb, setDbPathForTests } from "../../plugin/src/db.js";
import {
  askOperator,
  clearOperatorChannelAdapters,
  registerOperatorChannelAdapter,
  respondToOperatorRequest,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  type OperatorConfig,
} from "../../plugin/src/operatorChannel.js";
import { createTelegramAdapter } from "../../plugin/src/operatorChannels/telegram.js";

let tmpDb: string;
let nextMessageId: number;

beforeEach(() => {
  const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "operator-tg-"));
  tmpDb = nodePath.join(dir, "test.db");
  setDbPathForTests(tmpDb);
  nextMessageId = 0;

  const cfg: OperatorConfig = {
    channels: { telegram: [{ chat_id: "5551212", account: "main" }] },
    routing: { default: ["telegram"] },
  };
  setOperatorConfigReader(() => cfg);
  setOperatorOutboundSender(async () => ({
    ok: true,
    messageId: `out-${++nextMessageId}`,
    accountId: "main",
    conversationId: "5551212",
  }));
  clearOperatorChannelAdapters();
  registerOperatorChannelAdapter(createTelegramAdapter());
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  setOperatorConfigReader(null);
  setOperatorOutboundSender(null);
  clearOperatorChannelAdapters();
  try {
    nodeFs.rmSync(nodePath.dirname(tmpDb), { recursive: true, force: true });
  } catch {}
});

describe("Telegram operator reply matcher", () => {
  it("does not create or expose conversation ownership", () => {
    const adapter = createTelegramAdapter({ pluginId: "legacy-compatible" });
    expect(adapter.onOutbound).toBeUndefined();
    expect(adapter.onCancel).toBeUndefined();
  });

  it("uses native Reply to select the exact outbound request", async () => {
    const first = await askOperator({
      question: "approve A?",
      source: { kind: "agent", agentId: "main" },
    });
    await askOperator({
      question: "approve B?",
      source: { kind: "agent", agentId: "main" },
    });

    const result = await createTelegramAdapter().onInbound({
      channel: "telegram",
      accountId: "main",
      conversationId: "5551212",
      senderId: "operator-1",
      replyToMessageId: "out-1",
      content: "yes, use A",
    });

    expect(result).toEqual({
      matched: true,
      requestId: first.requestId,
      answer: "yes, use A",
      senderRef: "operator-1",
    });
  });

  it("uses a request token when several requests are pending", async () => {
    const first = await askOperator({
      question: "approve A?",
      source: { kind: "agent", agentId: "main" },
    });
    await askOperator({
      question: "approve B?",
      source: { kind: "agent", agentId: "main" },
    });

    const result = await createTelegramAdapter().onInbound({
      channel: "telegram",
      accountId: "main",
      conversationId: "5551212",
      content: `yes #OP-${first.token}`,
    });

    expect(result).toEqual({
      matched: true,
      requestId: first.requestId,
      answer: "yes",
      senderRef: undefined,
    });
  });

  it("accepts a plain reply when exactly one recent request is pending", async () => {
    const request = await askOperator({
      question: "approve?",
      source: { kind: "agent", agentId: "main" },
    });

    const result = await createTelegramAdapter().onInbound({
      channel: "telegram",
      accountId: "main",
      conversationId: "5551212",
      content: "yes",
    });

    expect(result).toEqual({
      matched: true,
      requestId: request.requestId,
      answer: "yes",
      senderRef: undefined,
    });
  });

  it("leaves an ambiguous plain reply as ordinary conversation", async () => {
    await askOperator({
      question: "approve A?",
      source: { kind: "agent", agentId: "main" },
    });
    await askOperator({
      question: "approve B?",
      source: { kind: "agent", agentId: "main" },
    });

    const result = await createTelegramAdapter().onInbound({
      channel: "telegram",
      accountId: "main",
      conversationId: "5551212",
      content: "yes",
    });

    expect(result).toEqual({ matched: false });
  });

  it("rejects a different chat, account, or empty answer", async () => {
    await askOperator({
      question: "approve?",
      source: { kind: "agent", agentId: "main" },
    });
    const adapter = createTelegramAdapter();

    await expect(
      adapter.onInbound({
        channel: "telegram",
        accountId: "main",
        conversationId: "other-chat",
        content: "yes",
      }),
    ).resolves.toEqual({ matched: false });
    await expect(
      adapter.onInbound({
        channel: "telegram",
        accountId: "other-bot",
        conversationId: "5551212",
        content: "yes",
      }),
    ).resolves.toEqual({ matched: false });
    await expect(
      adapter.onInbound({
        channel: "telegram",
        accountId: "main",
        conversationId: "5551212",
        content: "   ",
      }),
    ).resolves.toEqual({ matched: false });
  });

  it("does not match an already answered request", async () => {
    const request = await askOperator({
      question: "approve?",
      source: { kind: "agent", agentId: "main" },
    });
    await respondToOperatorRequest({
      requestId: request.requestId,
      answer: "earlier yes",
      via: "in-app",
    });

    const result = await createTelegramAdapter().onInbound({
      channel: "telegram",
      accountId: "main",
      conversationId: "5551212",
      content: `late yes #OP-${request.token}`,
    });

    expect(result).toEqual({ matched: false });
  });
});
