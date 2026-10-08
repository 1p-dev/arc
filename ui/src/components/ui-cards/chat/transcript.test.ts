import { describe, expect, it } from "vitest";
import { UI_RESPONSE_MARKER, countCardRows, lastCardAction, rowMentionsCard } from "./transcript";

const ID = "ui_abcdefghijklmnopqrst";
const marker = (uiId: string) => `Confirmed.\n\n${UI_RESPONSE_MARKER}${uiId} {"action":"confirm","round":1,"revision":1}-->`;

describe("finding the rows about a card", () => {
  it("sees the runtime's answer row by its metadata or by its marker, as a string or as parts", () => {
    expect(rowMentionsCard({ role: "user", content: "x", metadata: { custom: { uiResponse: { uiId: ID } } } }, ID)).toBe(true);
    expect(rowMentionsCard({ role: "user", content: marker(ID) }, ID)).toBe(true);
    expect(rowMentionsCard({ role: "user", content: [{ type: "text", text: marker(ID) }] }, ID)).toBe(true);
  });

  it("ignores other cards, other roles and prose that merely contains the id", () => {
    expect(rowMentionsCard({ role: "user", content: marker("ui_other0000000000000") }, ID)).toBe(false);
    expect(rowMentionsCard({ role: "assistant", content: marker(ID) }, ID)).toBe(false);
    expect(rowMentionsCard({ role: "user", content: `the card ${ID} was nice` }, ID)).toBe(false);
    // A longer id that starts with this one is a different card.
    expect(rowMentionsCard({ role: "user", content: `${UI_RESPONSE_MARKER}${ID}x {}-->` }, ID)).toBe(false);
  });

  it("counts, and counts nothing without a card or rows", () => {
    const rows = [{ role: "user", content: marker(ID) }, { role: "assistant", content: "ok" }, { role: "user", content: marker(ID) }];
    expect(countCardRows(rows, ID)).toBe(2);
    expect(countCardRows(rows, null)).toBe(0);
    expect(countCardRows(undefined, ID)).toBe(0);
  });
});

describe("naming the action that answered a card", () => {
  const row = (action: string, uiId = ID) => ({ role: "user", content: `Card: ${action}\n\n${UI_RESPONSE_MARKER}${uiId} {"action":"${action}","round":1,"revision":1} -->` });

  it("takes the latest answer, passing over a reopen and other cards' rows", () => {
    expect(lastCardAction([row("cancel"), row("reopen"), row("confirm"), row("choose", "ui_other0000000000000")], ID)).toBe("confirm");
    expect(lastCardAction([row("confirm"), row("reopen")], ID)).toBe("confirm");
  });

  it("reads the converter's metadata first, and says nothing without an answer row", () => {
    expect(lastCardAction([{ role: "user", content: "Picked.", metadata: { custom: { uiResponse: { uiId: ID, action: "choose" } } } }], ID)).toBe("choose");
    expect(lastCardAction([{ role: "assistant", content: "ok" }], ID)).toBeNull();
    expect(lastCardAction([row("reopen")], ID)).toBeNull();
    expect(lastCardAction(undefined, ID)).toBeNull();
    expect(lastCardAction([row("confirm")], null)).toBeNull();
  });
});
