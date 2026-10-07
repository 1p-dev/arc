import { describe, expect, it } from "vitest";
import { CHAT_LOADED_AT, arrivedAfterLoad } from "./arrival";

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
