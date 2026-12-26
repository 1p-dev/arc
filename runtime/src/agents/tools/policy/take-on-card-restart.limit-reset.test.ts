import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  keepWaitingTakeOnCard,
  markTakeOnCardAnswered,
  readWaitingTakeOnCards,
  tellTakeOnCardsDroppedOnRestart,
} from "./take-on-card-restart.js";

const limitReset = {
  provider: "example",
  account: "Sam (Example)",
  left: 1,
  count: 1,
  behindRouter: false,
  windows: [],
  reason: "The release build waits",
};
let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "take-on-limit-reset-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

it.each([
  [false, "expired"],
  [true, "unknown"],
])("after a restart names the account and what came of the card (answered: %s)", async (answered, outcome) => {
  const file = path.join(dir, "cards.json");
  const chat = "agent:main:main";
  const card = { id: "card-1", sessionKey: chat, cardSessionKey: chat, line: "Use it?", expiresAtMs: 1, limitReset };
  await keepWaitingTakeOnCard(card, { file });
  if (answered) {
    await markTakeOnCardAnswered("card-1", { file });
  }
  const notes: Array<Record<string, unknown>> = [];
  await tellTakeOnCardsDroppedOnRestart(await readWaitingTakeOnCards({ file }), {
    recordEntry: async () => undefined,
    deliverNote: async () => undefined,
    recordNote: async (note) => notes.push(note.data),
  });
  expect(notes).toEqual([expect.objectContaining({ limitReset, limitResetOutcome: outcome })]);
});
