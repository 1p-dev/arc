import { afterEach, describe, expect, it, vi } from "vitest";
import { AVATAR_POP_FRESH_MS, avatarPopClass } from "@/lib/avatarPop";

describe("avatarPopClass", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("only bounces during the short initial-arrival window", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-14T12:00:00Z"));
    const now = Date.now();

    expect(avatarPopClass(now - AVATAR_POP_FRESH_MS + 1)).toBe("animate-avatar-pop");
    expect(avatarPopClass(now - AVATAR_POP_FRESH_MS)).toBe("");
  });

  it("ignores absent and invalid timestamps", () => {
    expect(avatarPopClass(null)).toBe("");
    expect(avatarPopClass("not-a-date")).toBe("");
  });
});
