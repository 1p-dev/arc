/**
 * A reload holds a card's place at the height this browser last saw it draw at, at the chat's width (DECISIONS 41:
 * nothing beside a card moves when it draws), to the layout's own sub-pixel step, and a blocked or full storage never
 * breaks a card.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { rememberedHeight, rememberedHeightExact, rememberHeight } from "./heights";

const KEY = "aa:ui-cards:heights";
const stored = () => JSON.parse(window.localStorage.getItem(KEY) ?? "{}") as Record<string, number>;

describe("remembered card heights", () => {
  afterEach(() => {
    window.localStorage.clear();
    vi.restoreAllMocks();
  });

  it("keeps the height the card drew at, unrounded: a 647.875 px card holds 647.875, not 648", () => {
    // The operator's chat (planning/ui-cards/lanes/settle.md): a 648 px place under a 647.875 px card moved the transcript a pixel.
    expect(rememberedHeight("ui_a", 720)).toBeUndefined();
    rememberHeight("ui_a", 720, 647.875);
    expect(rememberedHeight("ui_a", 720)).toBe(647.875);
    expect(stored()).toEqual({ "ui_a@720": 647.875 });
    // Anything finer than the layout's 64th of a pixel is noise, and is stored to that step.
    rememberHeight("ui_a", 720, 412.6);
    expect(rememberedHeight("ui_a", 720)).toBe(412.59375);
    rememberHeight("ui_a", 720, 0);
    expect(rememberedHeight("ui_a", 720)).toBe(412.59375);
  });

  it("keeps a height per width, and a card not seen at this width takes the nearest width's", () => {
    rememberHeight("ui_a", 720, 647.875);
    rememberHeight("ui_a", 348.4, 739.5625);
    expect(rememberedHeight("ui_a", 720)).toBe(647.875);
    expect(rememberedHeight("ui_a", 348)).toBe(739.5625);
    expect(rememberedHeight("ui_a", 700)).toBe(647.875);
    expect(rememberedHeight("ui_a", 400)).toBe(739.5625);
    // Another card's heights are never taken.
    expect(rememberedHeight("ui_b", 720)).toBeUndefined();
    expect(stored()).toEqual({ "ui_a@720": 647.875, "ui_a@348": 739.5625 });
    // A mount with no width (not laid out) is not remembered.
    rememberHeight("ui_c", 0, 300);
    expect(stored()).not.toHaveProperty("ui_c@0");
  });

  it("tells an exact reserve from a guess: only a height drawn at this width counts as exact (the shell's reveal)", () => {
    rememberHeight("ui_a", 1440, 600);
    expect(rememberedHeightExact("ui_a", 1440)).toBe(600);
    // Seen only at 1440: at 820 the nearest-width height is a guess, which the shell holds on.
    expect(rememberedHeight("ui_a", 820)).toBe(600);
    expect(rememberedHeightExact("ui_a", 820)).toBeNull();
    expect(rememberedHeightExact("ui_unseen", 820)).toBeNull();
    rememberHeight("ui_a", 820, 621.5);
    expect(rememberedHeightExact("ui_a", 820)).toBe(621.5);
  });

  it("reads an entry from before the widths, and drops it once the card is remembered at a width", () => {
    window.localStorage.setItem(KEY, JSON.stringify({ ui_a: 648, ui_b: 300 }));
    expect(rememberedHeight("ui_a", 720)).toBe(648);
    rememberHeight("ui_a", 720, 647.875);
    expect(stored()).toEqual({ ui_b: 300, "ui_a@720": 647.875 });
    expect(rememberedHeight("ui_a", 720)).toBe(647.875);
  });

  it("keeps the newest two hundred entries", () => {
    for (let i = 0; i < 205; i += 1) rememberHeight(`ui_${i}`, 720, 300 + i);
    expect(rememberedHeight("ui_0", 720)).toBeUndefined();
    expect(rememberedHeight("ui_4", 720)).toBeUndefined();
    expect(rememberedHeight("ui_5", 720)).toBe(305);
    expect(rememberedHeight("ui_204", 720)).toBe(504);
  });

  it("falls back quietly when storage is blocked or holds something else", () => {
    window.localStorage.setItem(KEY, "not json");
    expect(rememberedHeight("ui_a", 720)).toBeUndefined();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(() => rememberHeight("ui_a", 720, 300)).not.toThrow();
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(rememberedHeight("ui_a", 720)).toBeUndefined();
  });
});
