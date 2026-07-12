import { describe, expect, it } from "vitest";

import { matchesSessionFilters } from "@/lib/search-session-filters";

describe("matchesSessionFilters", () => {
  const unreadPinned = { unread: true, isPinned: true };
  const unreadRecent = { unread: true, isPinned: false };
  const readPinned = { unread: false, isPinned: true };

  it("does not require metadata when no session filter is active", () => {
    expect(matchesSessionFilters(undefined, { pinnedOnly: false, unreadOnly: false })).toBe(true);
  });

  it("filters unread and pinned states independently", () => {
    expect(matchesSessionFilters(unreadRecent, { pinnedOnly: false, unreadOnly: true })).toBe(true);
    expect(matchesSessionFilters(readPinned, { pinnedOnly: false, unreadOnly: true })).toBe(false);
    expect(matchesSessionFilters(readPinned, { pinnedOnly: true, unreadOnly: false })).toBe(true);
    expect(matchesSessionFilters(unreadRecent, { pinnedOnly: true, unreadOnly: false })).toBe(false);
  });

  it("requires both states when both filters are active", () => {
    expect(matchesSessionFilters(unreadPinned, { pinnedOnly: true, unreadOnly: true })).toBe(true);
    expect(matchesSessionFilters(unreadRecent, { pinnedOnly: true, unreadOnly: true })).toBe(false);
    expect(matchesSessionFilters(readPinned, { pinnedOnly: true, unreadOnly: true })).toBe(false);
    expect(matchesSessionFilters(undefined, { pinnedOnly: true, unreadOnly: true })).toBe(false);
  });
});
