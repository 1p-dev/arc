/** @vitest-environment jsdom */
import { afterEach, describe, expect, it } from "vitest";
import { clearDraft, readDraft, updateDraft } from "../host/draft";
import { readRemovedFiles, writeRemovedFiles } from "../host/removed-files";
import { KEPT_PREFIX, onTypingChanged, readKeptTyping, takeKeptTyping } from "./kept-typing";
import { dropSentDrafts } from "./sent-draft";
import { clearVaultAgainMemory, dropVaultAgain, readVaultAgain, rememberVaultAgain } from "./vault-again";

const CARD = "ui_market";
const type = (words: string) => updateDraft(CARD, 1, (draft) => ({ ...draft, values: { "/stall": words } }));

afterEach(() => {
  sessionStorage.clear();
  clearVaultAgainMemory();
});

describe("what this tab keeps of the typing in a card", () => {
  it("is told of by every store that writes it, and read whole", () => {
    let told = 0;
    const off = onTypingChanged(CARD, () => (told += 1));
    const change = (run: () => void) => {
      const before = told;
      run();
      expect(told).toBeGreaterThan(before);
    };
    change(() => type("The corner"));
    change(() => writeRemovedFiles(CARD, 1, "photos", ["a.jpg"]));
    change(() => rememberVaultAgain(CARD, 1, 1, ["reader_key"]));
    expect(Object.keys(readKeptTyping(CARD))).toEqual([`${KEPT_PREFIX.draft}${CARD}:1`, `${KEPT_PREFIX.files}${CARD}:1`, `${KEPT_PREFIX.vaultAgain}${CARD}:1`]);
    change(() => clearDraft(CARD));
    expect(Object.keys(readKeptTyping(CARD))).toEqual([`${KEPT_PREFIX.files}${CARD}:1`, `${KEPT_PREFIX.sent}${CARD}:1`, `${KEPT_PREFIX.vaultAgain}${CARD}:1`]);
    change(() => dropSentDrafts(CARD));
    change(() => dropVaultAgain(CARD));
    off();
  });

  it("is replaced by what another page has, and read back by the stores", () => {
    type("The corner shop");
    writeRemovedFiles(CARD, 1, "photos", ["a.jpg"]);
    rememberVaultAgain(CARD, 1, 1, ["reader_key"]);
    const there = readKeptTyping(CARD);
    sessionStorage.clear();
    clearVaultAgainMemory();
    updateDraft(CARD, 2, (draft) => draft);
    takeKeptTyping(CARD, there);
    expect(readDraft(CARD, 1)?.values).toEqual({ "/stall": "The corner shop" });
    expect(readRemovedFiles(CARD, 1, "photos")).toEqual(["a.jpg"]);
    expect(readVaultAgain(CARD, 1, 1)).toEqual(["reader_key"]);
    expect(readDraft(CARD, 2)).toBeNull();
    // The card was answered there: nothing is left of it here.
    takeKeptTyping(CARD, {});
    expect(readKeptTyping(CARD)).toEqual({});
    expect(readVaultAgain(CARD, 1, 1)).toEqual([]);
  });

  it("takes only this card's own entries, whatever it is given", () => {
    takeKeptTyping(CARD, {
      "uc-draft:ui_other:1": "x",
      [`uc-draft:${CARD}:one`]: "x",
      [`uc-draft:${CARD}:1`]: 7,
      "player-one:token": "x",
      [`uc-sent:${CARD}:1`]: "{}",
    });
    expect({ ...sessionStorage }).toEqual({ [`uc-sent:${CARD}:1`]: "{}" });
    for (const junk of [null, "x", ["x"], undefined]) expect(() => takeKeptTyping(CARD, junk)).not.toThrow();
  });
});
