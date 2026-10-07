import { describe, expect, it } from "vitest";
import { UI_RESPONSE_MARKER, countCardRows, rowMentionsCard } from "./transcript";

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
