/**
 * A reload holds a card's place at the height this browser last saw it draw
 * at (DECISIONS 41: nothing below a card moves when it draws), and a blocked
 * or full storage never breaks a card.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { rememberedHeight, rememberHeight } from "./heights";

describe("remembered card heights", () => {
  afterEach(() => {
    window.localStorage.clear();
    vi.restoreAllMocks();
  });

  it("remembers a drawn card's height in whole pixels and reads it back", () => {
    expect(rememberedHeight("ui_a")).toBeUndefined();
    rememberHeight("ui_a", 412.6);
    expect(rememberedHeight("ui_a")).toBe(413);
    rememberHeight("ui_a", 0);
    expect(rememberedHeight("ui_a")).toBe(413);
  });

  it("keeps the newest two hundred cards", () => {
    for (let i = 0; i < 205; i += 1) rememberHeight(`ui_${i}`, 300 + i);
    expect(rememberedHeight("ui_0")).toBeUndefined();
    expect(rememberedHeight("ui_4")).toBeUndefined();
    expect(rememberedHeight("ui_5")).toBe(305);
    expect(rememberedHeight("ui_204")).toBe(504);
  });

  it("falls back quietly when storage is blocked or holds something else", () => {
    window.localStorage.setItem("aa:ui-cards:heights", "not json");
    expect(rememberedHeight("ui_a")).toBeUndefined();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(() => rememberHeight("ui_a", 300)).not.toThrow();
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(rememberedHeight("ui_a")).toBeUndefined();
  });
});
