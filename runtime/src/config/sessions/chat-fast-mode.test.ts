import { describe, expect, it } from "vitest";
import { countedChatFastMode, fastModeAfterReset, shownChatFastMode } from "./chat-fast-mode.js";

describe("a chat's fast mode switch", () => {
  it.each([
    ["turned on where its cost was shown", { fastMode: true, fastModeCostShown: true }, true, true],
    ["on from before its cost was shown", { fastMode: true }, undefined, false],
    ["off", { fastMode: false }, false, false],
    ["never set", {}, undefined, undefined],
    ["no row", undefined, undefined, undefined],
    ["a mark with no switch", { fastModeCostShown: true }, undefined, undefined],
  ])("%s", (_name, entry, counted, shown) => {
    expect(countedChatFastMode(entry)).toBe(counted);
    expect(shownChatFastMode(entry)).toBe(shown);
  });

  it("goes with a reset when it is on, and stays when it is off", () => {
    const none = { fastMode: undefined, fastModeCostShown: undefined, fastModeFor: undefined };
    // The keys are named although empty: a save merges them over the stored row.
    expect(fastModeAfterReset({ fastMode: true, fastModeCostShown: true })).toStrictEqual(none);
    expect(fastModeAfterReset({ fastMode: true })).toStrictEqual(none);
    expect(fastModeAfterReset(undefined)).toStrictEqual(none);
    expect(fastModeAfterReset({ fastMode: false })).toStrictEqual({ ...none, fastMode: false });
  });
});
