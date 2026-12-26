/**
 * A take-on card that asks to turn a provider or account back on: its facts go with the card, and the chat entry after
 * the answer says what came of it, so the page never reads that out of a sentence.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  keepWaitingTakeOnCard,
  markTakeOnCardAnswered,
  readWaitingTakeOnCards,
  tellTakeOnCardsDroppedOnRestart,
} from "./take-on-card-restart.js";
import {
  clearTakeOnCardsForTest,
  raiseTakeOnCardPending,
  type TakeOnCardAnswerNote,
  type TakeOnCardAsk,
} from "./take-on-card.js";

const chat = "agent:main:main";
const turnOn = {
  target: "provider" as const,
  provider: "example",
  providerName: "Example",
  account: "Shop",
  saved: "key" as const,
  body: "The new key was saved.",
  bills: [{ account: "Shop", how: "only when you pick it" }],
};

afterEach(() => clearTakeOnCardsForTest());

/** Raises the card, answers it at once, and gives what was asked, what was kept and the entry after the answer. */
async function answered(
  yes: boolean | null,
  onAnswer: () => Promise<TakeOnCardAnswerNote>,
  options: { markFails?: boolean; plain?: boolean } = {},
) {
  const asks: TakeOnCardAsk[] = [];
  const kept: Array<Record<string, unknown>> = [];
  const entries: Array<Record<string, unknown>> = [];
  await raiseTakeOnCardPending(
    { line: "Turn it on?", turn: { sessionKey: chat }, ...(options.plain ? {} : { turnOn }) },
    onAnswer,
    {
      askOperator: async (ask) => {
        asks.push(ask);
        return yes;
      },
      askingOrigin: () => undefined,
      recordNote: async (note) => entries.push(note.data ?? {}),
      waiting: {
        keep: async (card) => void kept.push(card),
        markAnswered: async () => {
          if (options.markFails) {
            throw new Error("disk full");
          }
        },
        forget: async () => undefined,
      },
    },
  );
  await vi.waitFor(() => expect(entries).toHaveLength(1));
  return { ask: asks[0], kept: kept[0], entry: entries[0] };
}

const broke = async (): Promise<TakeOnCardAnswerNote> => {
  throw new Error("broke off");
};

describe("a card that asks to turn something back on", () => {
  it("carries its facts to the card, the waiting store and the entry after it", async () => {
    const { ask, kept, entry } = await answered(true, async () => ({
      event: "completed",
      text: "On.",
      turnOnOutcome: "turned_on",
    }));
    expect(ask?.turnOn).toEqual(turnOn);
    expect(kept?.turnOn).toEqual(turnOn);
    expect(entry).toMatchObject({ turnOn, turnOnOutcome: "turned_on" });
    expect(entry).not.toHaveProperty("turnOnReason");
  });

  it("says why a yes turned nothing on", async () => {
    const { entry } = await answered(true, async () => ({
      event: "denied",
      text: "Not on.",
      turnOnOutcome: "not_turned_on",
      turnOnReason: "billing_changed",
    }));
    expect(entry).toMatchObject({ turnOnOutcome: "not_turned_on", turnOnReason: "billing_changed" });
  });

  it("claims nothing when the yes itself could not be saved", async () => {
    const onAnswer = vi.fn(broke);
    const { entry } = await answered(true, onAnswer, { markFails: true });
    expect(onAnswer).not.toHaveBeenCalled();
    expect(entry).toMatchObject({ turnOnOutcome: "unknown" });
  });

  it.each([
    [true, "unknown"],
    [false, "unknown"],
    [null, "expired"],
  ])("when the work after the answer %s breaks off, says %s", async (yes, outcome) => {
    const { entry } = await answered(yes, broke);
    expect(entry).toMatchObject({ turnOn, turnOnOutcome: outcome });
    expect(entry).not.toHaveProperty("turnOnReason");
  });

  it("puts none of it on any other card", async () => {
    const { ask, kept, entry } = await answered(true, broke, { plain: true });
    for (const data of [ask, kept, entry]) {
      expect(Object.keys(data ?? {}).filter((key) => key.startsWith("turnOn"))).toEqual([]);
    }
  });
});

describe("after a restart", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "take-on-turn-on-"));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it.each([
    [false, "restarted"],
    [true, "unknown"],
  ])("the entry has the card's facts and what came of it (answered: %s)", async (yes, outcome) => {
    const file = path.join(dir, "cards.json");
    const card = { id: "card-1", sessionKey: chat, cardSessionKey: chat, line: "Turn it on?", expiresAtMs: 1, turnOn };
    await keepWaitingTakeOnCard(card, { file });
    if (yes) {
      await markTakeOnCardAnswered("card-1", { file });
    }
    const notes: Array<Record<string, unknown>> = [];
    await tellTakeOnCardsDroppedOnRestart(await readWaitingTakeOnCards({ file }), {
      recordEntry: async () => undefined,
      deliverNote: async () => undefined,
      recordNote: async (note) => notes.push(note.data),
    });
    expect(notes).toEqual([expect.objectContaining({ turnOn, turnOnOutcome: outcome })]);
  });
});
