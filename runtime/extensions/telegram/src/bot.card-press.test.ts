/**
 * A card's button pressed in Telegram (planning/ui-cards slice 6), through
 * the real callback handler with a fake bot transport (the harness's grammY
 * double), into the real `crd` handler, the real cards runtime, the real
 * store and the real acceptor (`acceptUiResponseAtDoor`, on the connection
 * the gateway host builds for a channel press). The gateway's dispatch of the
 * turn is the end-to-end suite's (`src/ui-cards/channels/channels.e2e.gateway.test.ts`);
 * here the host's door is the acceptor itself.
 *
 * Pinned: the press is answered once, with the outcome as its notice; it is
 * never turned into a typed message; a stale button, a presser who may not
 * answer, and a value past 64 bytes change nothing; the accepted press moves
 * the card (the event the web card reads fires) and settles the message.
 */

import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cardPressClient, createCardChannelGatewayHost } from "../../../src/gateway/server/ui-cards-channels.js";
import { clearCoreInteractiveHandlersForTests } from "../../../src/plugins/interactive.js";
import { configureCardChannelHost } from "../../../src/ui-cards/channels/channels.js";
import { registerCardChoiceHandlers } from "../../../src/ui-cards/channels/press-entry.js";
import { onUiCardsChanged } from "../../../src/ui-cards/events.js";
import { acceptUiResponseAtDoor, installUiCards, type UiCardsRuntime } from "../../../src/ui-cards/index.js";
import type { CardRecord } from "../../../src/ui-cards/types.js";

const {
  answerCallbackQuerySpy,
  getLoadConfigMock,
  getOnHandler,
  replySpy,
  sendMessageSpy,
  telegramBotDepsForTest,
  telegramBotRuntimeForTest,
} = await import("./bot.create-telegram-bot.test-harness.js");

const loadConfig = getLoadConfigMock();
const OPERATOR = 9;
const CHAT = 1234;
const SESSION = "agent:main:telegram:direct:1234";
const UI_ID = "ui_cccccccccccccccccccc";

/** A confirm as `ui_show` stores it: the canon has compiled each Button's label into a Text child. */
const confirmCard = (): CardRecord => ({
  version: "v0.9.1",
  catalogue: "easy-chat@1",
  uiId: UI_ID,
  sessionKey: SESSION,
  projectId: null,
  title: "Send the report?",
  spec: {
    components: [
      { id: "root", component: "Column", children: ["body", "actions"] },
      { id: "body", component: "Text", text: "To the board, now." },
      { id: "actions", component: "Row", children: ["no", "yes"] },
      { id: "no", component: "Button", child: "no__label", action: { event: { name: "cancel" } } },
      {
        id: "yes",
        component: "Button",
        child: "yes__label",
        variant: "primary",
        action: { event: { name: "confirm" } },
      },
      { id: "no__label", component: "Text", text: "Cancel" },
      { id: "yes__label", component: "Text", text: "Confirm" },
    ],
  },
  data: {},
  finalActions: ["confirm", "cancel"],
  wait: true,
  round: 1,
  revision: 1,
  state: "open",
  allowedSenders: ["operator", `telegram:${OPERATOR}`],
  chatPending: false,
  ownerAgentId: "main",
  notes: null,
  createdAt: "2026-10-08T00:00:00.000Z",
  updatedAt: "2026-10-08T00:00:00.000Z",
  answeredEntryId: null,
});

let createTelegramBot: (opts: Record<string, unknown>) => unknown;
let runtime: UiCardsRuntime;
let edits: Array<{ channel: string; conversationId: string; messageId: string; text: string; interactive?: unknown }>;
let moves: string[];
let stopMoves: () => void;

beforeAll(async () => {
  const { createTelegramBot: base, setTelegramBotRuntimeForTest } = await import("./bot.js");
  setTelegramBotRuntimeForTest(
    telegramBotRuntimeForTest as unknown as Parameters<typeof setTelegramBotRuntimeForTest>[0],
  );
  createTelegramBot = (opts) => base({ ...(opts as Parameters<typeof base>[0]), telegramDeps: telegramBotDepsForTest });
});

beforeEach(async () => {
  const config = { channels: { telegram: { dmPolicy: "open", allowFrom: ["*"] } } };
  loadConfig.mockReturnValue(config);
  runtime = installUiCards({
    db: new DatabaseSync(":memory:"),
    validate: () => ({ ok: false, errors: [] }),
    expand: () => ({ ok: false, errors: [] }),
    limits: {
      maxComponents: 120,
      maxDepth: 12,
      maxRenderedNodes: 400,
      maxListItems: 100,
      maxVaultFields: 4,
      maxActionNames: 20,
      maxDataBytes: 32768,
      maxTextChars: 4000,
      maxLabelChars: 80,
      maxFieldLabelChars: 80,
    },
    catalogue: "easy-chat@1",
  });
  edits = [];
  const real = createCardChannelGatewayHost({
    getConfig: () => config as never,
    channelHasButtons: () => true,
    dispatch: async () => ({ ok: false }),
    warn: () => {},
  });
  configureCardChannelHost({
    ...real,
    textLimit: () => 4000,
    deliver: async () => [{ conversationId: String(CHAT), messageId: "12" }],
    editMessage: async (params) => {
      edits.push(params);
      return true;
    },
    isOperatorSender: ({ senderId }) => senderId === String(OPERATOR),
    webLink: () => undefined,
    // The door, as the gateway's `agent` handler opens it for this press: the real acceptor, on the host's connection.
    pressAsTurn: async (turn) => {
      const accepted = await acceptUiResponseAtDoor({
        uiResponse: {
          uiId: turn.uiId,
          round: turn.round,
          revision: turn.revision,
          action: turn.action,
          values: turn.values,
        },
        sessionKey: turn.sessionKey,
        client: cardPressClient(turn),
        idempotencyKey: turn.pressKey,
      });
      return accepted.ok ? { ok: true } : { ok: false, reason: accepted.reason, message: accepted.message };
    },
  });
  clearCoreInteractiveHandlersForTests();
  registerCardChoiceHandlers("ui-cards-test");
  runtime.store.create(confirmCard());
  await runtime.channels.project(runtime.store.get(UI_ID) as CardRecord, {
    channel: "telegram",
    to: `telegram:${CHAT}`,
    allowedSenders: ["operator", `telegram:${OPERATOR}`],
  });
  moves = [];
  stopMoves = onUiCardsChanged((change) => moves.push(change.state));
  answerCallbackQuerySpy.mockClear();
  replySpy.mockClear();
  sendMessageSpy.mockClear();
  createTelegramBot({ token: "tok", config });
});

afterEach(() => {
  stopMoves();
  configureCardChannelHost(null);
  clearCoreInteractiveHandlersForTests();
  runtime.dispose();
});

/** Callback ids are remembered process-wide (the dispatch's dedupe), so each press gets its own. */
let pressSeq = 0;

async function press(data: string, fromId = OPERATOR, callbackId = `cbq-card-${(pressSeq += 1)}`) {
  const callbackHandler = getOnHandler("callback_query") as (ctx: Record<string, unknown>) => Promise<void>;
  await callbackHandler({
    callbackQuery: {
      id: callbackId,
      data,
      from: { id: fromId, first_name: "Ada", username: "ada" },
      message: { chat: { id: CHAT, type: "private" }, date: 1736380800, message_id: 12, text: "Send the report?" },
    },
    me: { username: "openclaw_bot" },
    getFile: async () => ({ download: async () => new Uint8Array() }),
  });
}

describe("a card's button pressed in Telegram", () => {
  it("answers the card through the acceptor, tells the presser once, and settles the message", async () => {
    await press(`crd:${UI_ID}:1:1`, OPERATOR, "cbq-card");

    expect(answerCallbackQuerySpy.mock.calls).toEqual([["cbq-card", { text: "✅ Confirm" }]]);
    expect(runtime.store.get(UI_ID)?.state).toBe("pending");
    expect(runtime.store.lockInfo(UI_ID)?.pressKey).toBe("crd-telegram-cbq-card");
    await vi.waitFor(() => {
      expect(moves).toEqual(["pending"]);
    });
    expect(edits).toEqual([
      {
        channel: "telegram",
        conversationId: String(CHAT),
        messageId: "12",
        text: "**Send the report?**\n\nTo the board, now.\n\n✅ Confirm",
      },
    ]);
    // A press is never a typed message.
    expect(replySpy).not.toHaveBeenCalled();
    expect(sendMessageSpy).not.toHaveBeenCalled();
  });

  it("gives the message its buttons back when the press's turn is dropped and the card opens again", async () => {
    await press(`crd:${UI_ID}:1:1`);
    await vi.waitFor(() => {
      expect(edits).toHaveLength(1);
    });
    // The door gives the lock back (a dropped turn, `release()`): the card is open at the same revision.
    expect(runtime.store.transition(UI_ID, "pending", "open", { pressKey: null, pendingSince: null })?.state).toBe(
      "open",
    );
    await vi.waitFor(() => {
      expect(edits).toHaveLength(2);
    });
    expect(edits[1]).toEqual({
      channel: "telegram",
      conversationId: String(CHAT),
      messageId: "12",
      text: "**Send the report?**\n\nTo the board, now.",
      interactive: {
        blocks: [
          {
            type: "buttons",
            buttons: [
              { label: "Cancel", value: `crd:${UI_ID}:1:0` },
              { label: "Confirm", value: `crd:${UI_ID}:1:1`, style: "primary" },
            ],
          },
        ],
      },
    });
    // And a press on it answers again.
    answerCallbackQuerySpy.mockClear();
    await press(`crd:${UI_ID}:1:0`, OPERATOR, "cbq-again");
    expect(answerCallbackQuerySpy.mock.calls).toEqual([["cbq-again", { text: "✅ Cancel" }]]);
  });

  it("tells a second press the card is being answered, and changes nothing", async () => {
    await press(`crd:${UI_ID}:1:1`, OPERATOR, "cbq-first");
    answerCallbackQuerySpy.mockClear();
    await press(`crd:${UI_ID}:1:0`, OPERATOR, "cbq-second");
    expect(answerCallbackQuerySpy.mock.calls).toEqual([["cbq-second", { text: "⏳" }]]);
    expect(runtime.store.lockInfo(UI_ID)?.pressKey).toBe("crd-telegram-cbq-first");
  });

  it("refuses a stale button and a presser who may not answer, leaving the card open", async () => {
    await press(`crd:${UI_ID}:2:1`, OPERATOR, "cbq-stale");
    await press(`crd:${UI_ID}:1:1`, 77, "cbq-stranger");
    expect(answerCallbackQuerySpy.mock.calls).toEqual([
      ["cbq-stale", { text: "⌛" }],
      ["cbq-stranger", { text: "⛔" }],
    ]);
    expect(runtime.store.get(UI_ID)?.state).toBe("open");
    expect(moves).toEqual([]);
    expect(edits).toEqual([]);
    expect(replySpy).not.toHaveBeenCalled();
  });

  it("swallows a card value past 64 bytes: answered without words, never a message, the card untouched", async () => {
    await press(`crd:${UI_ID}:1:1${"0".repeat(40)}`, OPERATOR, "cbq-long");
    expect(answerCallbackQuerySpy.mock.calls).toEqual([["cbq-long"]]);
    expect(runtime.store.get(UI_ID)?.state).toBe("open");
    expect(replySpy).not.toHaveBeenCalled();
    expect(sendMessageSpy).not.toHaveBeenCalled();
  });
});
