/**
 * The two decisions under the channel projection that have no gateway in
 * them: where a card shown in a turn goes and who may answer it there
 * (`cardChannelRoute`), and the delivery rows' one-writer settle that keeps
 * the press path and the change listener from both editing a message.
 */

import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { migrateEasyDb } from "../../easy-db/schema.js";
import { migration } from "../../migrations/2026-10-08-ui-card-deliveries.js";
import { type CardChannelHost, cardChannelRoute, normaliseCardConversation } from "./channels.js";
import { createUiCardDeliveriesStore } from "./deliveries.js";

function host(buttons: boolean): CardChannelHost {
  return {
    channelHasButtons: () => buttons,
    textLimit: () => undefined,
    deliver: async () => [],
    editMessage: async () => false,
    isOperatorSender: () => false,
    pressAsTurn: async () => ({ ok: true }),
    webLink: () => undefined,
    warn: () => {},
  };
}

describe("where a card shown in a turn goes", () => {
  const dm = {
    messageChannel: "telegram",
    messageTo: "telegram:5550001",
    requesterSenderId: "5550001",
    agentAccountId: "work",
  };

  it("goes to a Telegram direct chat, answerable by the operator and the chat's own peer", () => {
    expect(cardChannelRoute(dm, host(true))).toEqual({
      channel: "telegram",
      to: "telegram:5550001",
      accountId: "work",
      allowedSenders: ["operator", "telegram:5550001"],
    });
  });

  it("goes to a group answerable by the operator alone, in its topic", () => {
    expect(
      cardChannelRoute(
        {
          messageChannel: "telegram",
          messageTo: "telegram:-100555",
          groupId: "-100555",
          requesterSenderId: "7770001",
          messageThreadId: 42,
        },
        host(true),
      ),
    ).toEqual({ channel: "telegram", to: "telegram:-100555", threadId: "42", allowedSenders: ["operator"] });
  });

  it("goes nowhere from the web chat, a channel that is not projected, one without buttons, or with nowhere to send", () => {
    expect(cardChannelRoute({ ...dm, messageChannel: "webchat" }, host(true))).toBeNull();
    expect(cardChannelRoute({ ...dm, messageChannel: "whatsapp", messageTo: "+4400000" }, host(true))).toBeNull();
    expect(cardChannelRoute({ ...dm, messageChannel: "email" }, host(true))).toBeNull();
    expect(cardChannelRoute(dm, host(false))).toBeNull();
    expect(cardChannelRoute({ ...dm, messageTo: " " }, host(true))).toBeNull();
    expect(cardChannelRoute(dm, null)).toBeNull();
  });

  it("spells a chat one way, with or without the channel prefix or a topic", () => {
    expect(normaliseCardConversation("telegram", "telegram:5550001")).toBe("5550001");
    expect(normaliseCardConversation("telegram", "-100555:topic:42")).toBe("-100555");
    expect(normaliseCardConversation("telegram", "5550001")).toBe("5550001");
  });
});

describe("the delivery rows", () => {
  function store() {
    const db = new DatabaseSync(":memory:");
    migrateEasyDb(db);
    migration.run({ db, log: { info() {}, warn() {} } });
    return createUiCardDeliveriesStore({ db, now: () => Date.UTC(2026, 9, 8) });
  }

  it("settles a message once, whoever asks first, and opens it again at a new revision", () => {
    const deliveries = store();
    deliveries.record({
      uiId: "ui_aaaaaaaaaaaaaaaaaaaa",
      channel: "Telegram",
      accountId: "Default",
      conversationId: "5550001",
      messageId: "100",
      target: "telegram:5550001",
      revision: 1,
    });
    const [row] = deliveries.forCard("ui_aaaaaaaaaaaaaaaaaaaa");
    expect(row).toMatchObject({ channel: "telegram", accountId: "", settled: false, revision: 1 });
    if (!row) {
      throw new Error("no row");
    }
    deliveries.noteAnswer(row.uiId, "Confirm");
    expect(deliveries.settle(row)).toBe(true);
    expect(deliveries.settle(row)).toBe(false);
    expect(deliveries.forCard(row.uiId)[0]).toMatchObject({ settled: true, answerLabel: "Confirm" });
    deliveries.reopen(row, 2);
    expect(deliveries.forCard(row.uiId)[0]).toMatchObject({ settled: false, revision: 2 });
    expect(deliveries.forCard(row.uiId)[0]?.answerLabel).toBeUndefined();
    expect(deliveries.settle(row)).toBe(true);
  });

  it("drops rows past their keep", () => {
    const deliveries = store();
    deliveries.record({
      uiId: "ui_bbbbbbbbbbbbbbbbbbbb",
      channel: "telegram",
      accountId: "",
      conversationId: "1",
      messageId: "7",
      target: "1",
      revision: 1,
    });
    expect(deliveries.prune("2026-10-01T00:00:00.000Z")).toBe(0);
    expect(deliveries.prune("2026-10-09T00:00:00.000Z")).toBe(1);
    expect(deliveries.forCard("ui_bbbbbbbbbbbbbbbbbbbb")).toEqual([]);
  });
});
