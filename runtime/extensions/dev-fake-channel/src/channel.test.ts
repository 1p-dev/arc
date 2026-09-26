import { beforeEach, describe, expect, it } from "vitest";
import { buttonsFromRows, devFakeChannelPlugin, normalizeDevFakeTarget } from "./channel.js";
import { createDevFakeOutbox, DEV_FAKE_OUTBOX_MAX_MESSAGES, getDevFakeOutbox } from "./outbox.js";

/**
 * What the platform sends on the fake channel, through the surfaces a real
 * channel offers: the outbound adapter (text, buttons, media) and the shared
 * message tool's send and edit actions. Every message lands in the outbox with
 * a channel message id, and an edit changes the message it names.
 */

const cfg = {} as never;
const outbound = devFakeChannelPlugin.outbound;
const actions = devFakeChannelPlugin.actions;

beforeEach(() => {
  getDevFakeOutbox().reset();
});

describe("outbound capture", () => {
  it("records a text send with a fresh channel message id, and hands the id back as a platform would", async () => {
    const first = await outbound.sendText({ cfg, to: "operator", text: "Ship it?", accountId: "default" });
    const second = await outbound.sendText({ cfg, to: "dev-fake-channel:operator", text: "And now?" });

    expect(first).toMatchObject({ channel: "dev-fake-channel", conversationId: "operator" });
    expect(first.messageId).toMatch(/^dfc-[0-9a-f]{6}-\d+$/);
    expect(second.messageId).not.toBe(first.messageId);

    const { messages } = getDevFakeOutbox().list();
    expect(messages.map((message) => [message.messageId, message.conversationId, message.text, message.via])).toEqual([
      [first.messageId, "operator", "Ship it?", "outbound"],
      [second.messageId, "operator", "And now?", "outbound"],
    ]);
  });

  it("keeps the buttons of an interactive payload, a button's id being its value", async () => {
    const sent = await outbound.sendPayload({
      cfg,
      to: "operator",
      text: "",
      payload: {
        text: "Deploy to production?",
        interactive: {
          blocks: [
            {
              type: "buttons",
              buttons: [
                { label: "Yes", value: "yes" },
                { label: "No", value: "no" },
              ],
            },
          ],
        },
      },
    });

    expect(getDevFakeOutbox().get(sent.messageId)).toMatchObject({
      text: "Deploy to production?",
      buttons: [
        { id: "yes", label: "Yes" },
        { id: "no", label: "No" },
      ],
    });
  });

  it("draws a select's options as buttons and falls back to the interactive text", async () => {
    const sent = await outbound.sendPayload({
      cfg,
      to: "operator",
      text: "",
      payload: {
        interactive: {
          blocks: [
            { type: "text", text: "Which region?" },
            { type: "select", options: [{ label: "Europe", value: "eu" }] },
          ],
        },
      },
    });

    expect(getDevFakeOutbox().get(sent.messageId)).toMatchObject({
      text: "Which region?",
      buttons: [{ id: "eu", label: "Europe" }],
    });
  });

  it("records the reply-to and the media of a send", async () => {
    const asked = await outbound.sendText({ cfg, to: "operator", text: "Question" });
    const answered = await outbound.sendMedia({
      cfg,
      to: "operator",
      text: "Chart attached",
      mediaUrl: "https://example.test/chart.png",
      replyToId: asked.messageId,
    });

    expect(getDevFakeOutbox().get(answered.messageId)).toMatchObject({
      replyToId: asked.messageId,
      mediaUrls: ["https://example.test/chart.png"],
    });
  });

  it("addresses the fake operator when a send names nobody", () => {
    expect(outbound.resolveTarget({ to: "" })).toEqual({ ok: true, to: "operator" });
    expect(outbound.resolveTarget({ to: "user:someone" })).toEqual({ ok: true, to: "someone" });
    expect(normalizeDevFakeTarget(" dev-fake-channel:operator ")).toBe("operator");
    expect(devFakeChannelPlugin.config.resolveDefaultTo()).toBe("operator");
  });

  it("declares itself a rich channel that supports reply-to, edits and buttons", () => {
    expect(devFakeChannelPlugin.capabilities).toMatchObject({ reply: true, edit: true });
    expect(actions.describeMessageTool({ cfg })).toMatchObject({
      actions: ["send", "edit"],
      capabilities: ["interactive", "buttons"],
    });
    expect(actions.supportsAction!({ action: "edit" })).toBe(true);
    expect(actions.supportsAction!({ action: "react" })).toBe(false);
  });

  it("is never counted as configured and stays off the setup cards", () => {
    expect(devFakeChannelPlugin.config.listAccountIds()).toEqual(["default"]);
    expect(devFakeChannelPlugin.config.isConfigured()).toBe(false);
    expect(devFakeChannelPlugin.meta.setupless).toBe(true);
  });
});

describe("edits", () => {
  it("edits a message by id: new text, buttons removed, history kept, and the edit shows after the cursor", async () => {
    const sent = await outbound.sendPayload({
      cfg,
      to: "operator",
      text: "",
      payload: {
        text: "Deploy?",
        interactive: { blocks: [{ type: "buttons", buttons: [{ label: "Yes", value: "yes" }] }] },
      },
    });
    const { cursor } = getDevFakeOutbox().list();

    const result = await actions.handleAction!({
      channel: "dev-fake-channel",
      action: "edit",
      cfg,
      params: { messageId: sent.messageId, message: "Answered: yes", buttons: [] },
    });

    expect(result.details).toMatchObject({ messageId: sent.messageId, text: "Answered: yes", buttons: [] });
    const after = getDevFakeOutbox().list({ since: cursor });
    expect(after.messages).toHaveLength(1);
    expect(after.messages[0]).toMatchObject({
      messageId: sent.messageId,
      text: "Answered: yes",
      buttons: [],
      original: { text: "Deploy?", buttons: [{ id: "yes", label: "Yes" }] },
      edits: [{ text: "Answered: yes", buttons: [] }],
    });
  });

  it("drops the buttons an edit does not restate, as Telegram's editMessageText does, and keeps those it does", async () => {
    const sent = await actions.handleAction!({
      channel: "dev-fake-channel",
      action: "send",
      cfg,
      params: { to: "operator", message: "Pick one", buttons: [[{ text: "A", callback_data: "a" }]] },
    });
    const messageId = (sent.details as { messageId: string }).messageId;

    await actions.handleAction!({
      channel: "dev-fake-channel",
      action: "edit",
      cfg,
      params: { messageId, message: "Pick one (reminder)", buttons: [[{ text: "A", callback_data: "a" }]] },
    });
    expect(getDevFakeOutbox().get(messageId)).toMatchObject({
      text: "Pick one (reminder)",
      buttons: [{ id: "a", label: "A" }],
      via: "action",
    });

    // The shape the operator channel's settle edit sends: `{ to, messageId, message }`.
    await actions.handleAction!({
      channel: "dev-fake-channel",
      action: "edit",
      cfg,
      params: { to: "operator", messageId, message: "Pick one\n\n✅ A" },
    });
    expect(getDevFakeOutbox().get(messageId)).toMatchObject({ text: "Pick one\n\n✅ A", buttons: [] });
  });

  it("refuses to edit a message it never sent", async () => {
    await expect(
      actions.handleAction!({
        channel: "dev-fake-channel",
        action: "edit",
        cfg,
        params: { messageId: "dfc-000000-99", message: "x" },
      }),
    ).rejects.toThrow(/no message dfc-000000-99/);
  });
});

describe("the outbox", () => {
  it("pages forward from a cursor, and a reset empties it without reusing an id or a cursor", () => {
    const outbox = createDevFakeOutbox("abc123");
    const first = outbox.record({ conversationId: "operator", text: "one", via: "outbound" });
    outbox.record({ conversationId: "someone-else", text: "two", via: "outbound" });
    outbox.record({ conversationId: "operator", text: "three", via: "outbound" });

    const page = outbox.list({ limit: 2 });
    expect(page.messages.map((message) => message.text)).toEqual(["one", "two"]);
    expect(page.more).toBe(true);
    expect(outbox.list({ since: page.cursor }).messages.map((message) => message.text)).toEqual(["three"]);
    expect(outbox.list({ conversationId: "operator" }).messages.map((message) => message.text)).toEqual([
      "one",
      "three",
    ]);

    const before = outbox.list().cursor;
    expect(outbox.reset()).toBe(3);
    const next = outbox.record({ conversationId: "operator", text: "four", via: "outbound" });
    expect(next.messageId).not.toBe(first.messageId);
    expect(next.seq).toBeGreaterThan(before);
    expect(outbox.list().messages.map((message) => message.text)).toEqual(["four"]);
  });

  it("keeps only the newest messages", () => {
    const outbox = createDevFakeOutbox("abc123");
    for (let index = 0; index <= DEV_FAKE_OUTBOX_MAX_MESSAGES; index += 1) {
      outbox.record({ conversationId: "operator", text: `m${index}`, via: "outbound" });
    }
    const all = outbox.list({ limit: DEV_FAKE_OUTBOX_MAX_MESSAGES });
    expect(all.messages).toHaveLength(DEV_FAKE_OUTBOX_MAX_MESSAGES);
    expect(all.messages[0].text).toBe("m1");
  });

  it("reads the message tool's button rows, nested or flat", () => {
    expect(buttonsFromRows([[{ text: "Yes", callback_data: "yes" }], [{ text: "No", callback_data: "no" }]])).toEqual([
      { id: "yes", label: "Yes" },
      { id: "no", label: "No" },
    ]);
    expect(buttonsFromRows([{ label: "Maybe", value: "maybe" }, { text: "no id" }])).toEqual([
      { id: "maybe", label: "Maybe" },
    ]);
  });
});
