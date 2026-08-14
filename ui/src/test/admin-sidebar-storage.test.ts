import { describe, expect, it } from "vitest";

/**
 * The Admin menu's open/closed state is persisted under a key that USED to hold
 * a single group name as a bare string. Reading it back with JSON.parse throws
 * on that old value, and because the read happens during render it took the
 * whole app down, not just the menu. Anything unparseable must degrade to "no
 * groups closed".
 */
function readClosedGroups(stored: string | null): Set<string> {
  try {
    if (!stored) return new Set<string>();
    const parsed: unknown = JSON.parse(stored);
    return new Set(
      Array.isArray(parsed) ? parsed.filter((k): k is string => typeof k === "string") : [],
    );
  } catch {
    return new Set<string>();
  }
}

describe("Admin menu persisted group state", () => {
  it("reads the current array form", () => {
    expect([...readClosedGroups('["admin-models","admin-security"]')])
      .toEqual(["admin-models", "admin-security"]);
  });

  it("survives the old bare-string value instead of throwing", () => {
    expect(readClosedGroups("admin-instance").size).toBe(0);
  });

  it("survives an absent, empty or malformed value", () => {
    expect(readClosedGroups(null).size).toBe(0);
    expect(readClosedGroups("").size).toBe(0);
    expect(readClosedGroups("{").size).toBe(0);
    expect(readClosedGroups('{"not":"an array"}').size).toBe(0);
    expect(readClosedGroups("[1,2,null]").size).toBe(0);
  });
});
