import { beforeEach, describe, expect, it } from "vitest";
import { CHAT_LOADED_AT, arrivedAfterLoad, entersWithMove, markDrawn, resetDrawnForTest } from "./arrival";

describe("whether a card is new to the person", () => {
  it("is new when its reply began after the chat loaded, and from history otherwise", () => {
    expect(arrivedAfterLoad(new Date(CHAT_LOADED_AT + 1))).toBe(true);
    expect(arrivedAfterLoad(new Date(CHAT_LOADED_AT))).toBe(false);
    expect(arrivedAfterLoad(new Date(CHAT_LOADED_AT - 60_000))).toBe(false);
    expect(arrivedAfterLoad(new Date(5000), 1000)).toBe(true);
  });

  it("treats a missing or invalid time as history: no move for what cannot be dated", () => {
    expect(arrivedAfterLoad(undefined)).toBe(false);
    expect(arrivedAfterLoad(new Date("not a date"))).toBe(false);
  });
});

describe("whether a mount of a card enters with the move", () => {
  beforeEach(resetDrawnForTest);
  const fresh = new Date(CHAT_LOADED_AT + 1000);

  it("moves a card that appeared after the page loaded, the first time the page draws it", () => {
    expect(entersWithMove(["call_1", "ui_a"], fresh)).toBe(true);
    expect(entersWithMove(["call_1", "ui_a"], new Date(CHAT_LOADED_AT - 1000))).toBe(false);
  });

  it("draws a card at rest on every later mount, as when a later turn remounts the chat's cards", () => {
    markDrawn(["call_1", "ui_a"]);
    expect(entersWithMove(["call_1", "ui_a"], fresh)).toBe(false);
    // Known by either id: the tool call before its result names the card, the card id after.
    expect(entersWithMove(["call_1", null], fresh)).toBe(false);
    expect(entersWithMove([undefined, "ui_a"], fresh)).toBe(false);
    expect(entersWithMove(["call_2", "ui_b"], fresh)).toBe(true);
  });

  it("remembers nothing for a mount with no id", () => {
    markDrawn([undefined, null]);
    expect(entersWithMove([undefined, null], fresh)).toBe(true);
  });
});
