/**
 * The two decisions under the channel projection that have no gateway in
 * them: where a card shown in a turn goes and who may answer it there
 * (`cardChannelRoute`), and the delivery rows' one-writer settle that keeps
 * the press path and the change listener from both editing a message.
 */

import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  CATALOGUE_ID,
  CATALOGUE_VERSION,
  LIMITS,
  validateCardStructure,
  validateDataModel,
} from "../../canon/a2ui-chat-catalogue.mjs";
import { migration as instancesMigration } from "../../migrations/2026-10-07-ui-instances.js";
import { migration } from "../../migrations/2026-10-08-ui-card-deliveries.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import { createUiResponseAcceptor } from "../accept.js";
import { createCardBuilder } from "../build.js";
import { getRecipe } from "../recipes/index.js";
import { createUiInstancesStore } from "../store.js";
import { type CardChannelHost, cardChannelRoute, createCardChannels, normaliseCardConversation } from "./channels.js";
import { createUiCardDeliveriesStore } from "./deliveries.js";
import { CARD_MARKS, projectCard, settledCardText } from "./projection.js";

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
    migratePlayerOneDb(db);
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

describe("a question settled on a channel (DECISIONS 88)", () => {
  const NOTE = "The Grand Harbour, with Valletta on one side and the Three Cities on the other.";
  const QUESTION_ID = "ui_quizquizquizquizquiz";
  const TAP_ID = "ui_taptaptaptaptaptapta";

  function setup() {
    const db = new DatabaseSync(":memory:");
    migratePlayerOneDb(db);
    migration.run({ db, log: { info() {}, warn() {} } });
    instancesMigration.run({ db, log: { info() {}, warn() {} } });
    const store = createUiInstancesStore({ db, now: () => 0 });
    const deliveries = createUiCardDeliveriesStore({ db, now: () => 0 });
    const accept = createUiResponseAcceptor({ store, now: () => 0, limits: LIMITS });
    const edits: string[] = [];
    let message = 100;
    const fake: CardChannelHost = {
      channelHasButtons: () => true,
      textLimit: () => undefined,
      deliver: async () => [{ conversationId: "5550001", messageId: String((message += 1)) }],
      editMessage: async ({ text }) => {
        edits.push(text);
        return true;
      },
      isOperatorSender: () => true,
      // The door the operator's chat takes: the acceptor locks the card and composes the answer.
      pressAsTurn: async (turn) => {
        const result = accept({
          uiResponse: {
            uiId: turn.uiId,
            round: turn.round,
            revision: turn.revision,
            action: turn.action,
            values: turn.values,
            idempotencyKey: turn.pressKey,
          },
          sessionKey: turn.sessionKey,
          operatorConnection: true,
          transcriptPath: null,
        });
        return result.ok ? { ok: true } : { ok: false, reason: result.reason, message: result.message };
      },
      webLink: () => undefined,
      warn: () => {},
    };
    const channels = createCardChannels({ store, deliveries, host: () => fake });
    const route = { channel: "telegram", to: "telegram:5550001", allowedSenders: ["operator"] };
    const builder = createCardBuilder({
      validate: validateCardStructure,
      validateDataModel,
      limits: LIMITS,
      catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    });
    const show = async (name: string, uiId: string) => {
      const recipe = getRecipe(name)!;
      const built = builder.build(
        {
          title: recipe.title,
          summary: recipe.summary,
          components: recipe.components,
          data: recipe.data,
          finalActions: recipe.finalActions,
        },
        { sessionKey: "agent:main:main" },
        { uiId, at: "2026-10-11T00:00:00.000Z" },
      );
      if (!built.ok) {
        throw new Error(JSON.stringify(built.errors));
      }
      const record = store.create({ ...built.record, allowedSenders: ["operator"] });
      await channels.project(record, route);
      return record;
    };
    const notices: string[] = [];
    const press = (uiId: string, index: number) =>
      channels.answerPress({
        channel: "telegram",
        conversationId: "5550001",
        senderId: "5550001",
        isGroup: false,
        pressId: `p-${uiId}-${index}`,
        choice: { uiId, revision: 1, index },
        notice: async (text) => {
          notices.push(text);
        },
      });
    return { store, channels, edits, notices, press, show };
  }

  it("ends the settled message with the pick marked and the note in place of the answer mark, and tells the presser the same", async () => {
    const { channels, edits, notices, press, show } = setup();
    try {
      const record = await show("pick-and-reveal", QUESTION_ID);
      // Kotor, the second option: a wrong pick, read from the press's own values while the card is pending.
      expect(await press(QUESTION_ID, 1)).toMatchObject({ kind: "answered", uiId: QUESTION_ID });
      const line = `✗ Kotor · ✓ Valletta\n${NOTE}`;
      expect(notices).toEqual([line]);
      expect(edits).toEqual([`${projectCard(record).text}\n\n${line}`]);
      expect(edits[0]).not.toContain(CARD_MARKS.answered);
    } finally {
      channels.dispose();
    }
  });

  it("settles a question answered on the web the same way, from the pick in its data", async () => {
    const { store, channels, edits, show } = setup();
    try {
      const record = await show("pick-and-reveal", QUESTION_ID);
      store.transition(QUESTION_ID, "open", "pending", { pressKey: "web-1" });
      store.transition(QUESTION_ID, "pending", "answered", {
        answeredEntryId: "entry-1",
        data: { ...record.data, pick: "valletta" },
      });
      await channels.sync(QUESTION_ID);
      expect(edits.at(-1)).toBe(`${projectCard(record).text}\n\n✓ Valletta\n${NOTE}`);
    } finally {
      channels.dispose();
    }
  });

  it("settles a card without a reveal exactly as before: the mark and the answer's words", async () => {
    const { channels, edits, notices, press, show } = setup();
    try {
      const record = await show("one-tap", TAP_ID);
      expect(await press(TAP_ID, 1)).toMatchObject({ kind: "answered", label: "Pro" });
      expect(notices).toEqual([`${CARD_MARKS.answered} Pro`]);
      expect(edits).toEqual([settledCardText(projectCard(record).text, CARD_MARKS.answered, "Pro")]);
    } finally {
      channels.dispose();
    }
  });
});
