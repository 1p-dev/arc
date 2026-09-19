import { describe, expect, it } from "vitest";
import {
  A2A_GRANT_DIRECTIONS,
  A2A_GRANT_STATES,
  A2A_INCOMING_GRANT_DIRECTION,
  A2A_OUTGOING_GRANT_DIRECTION,
  isA2aGrantDirection,
  isA2aGrantState,
  isA2aGrantUsable,
} from "./a2a-grant-state.js";

/**
 * The grant vocabulary and its one comparator.
 *
 * `isA2aGrantUsable` is the whole admission decision, so its fail-closed
 * behaviour on an unreadable value is the case that matters: widen it to "not
 * revoked" and a pending grant nobody approved admits a peer.
 */

describe("the grant vocabulary", () => {
  it("names three states and two directions", () => {
    expect([...A2A_GRANT_STATES]).toEqual(["pending", "active", "revoked"]);
    expect([...A2A_GRANT_DIRECTIONS]).toEqual(["import", "export"]);
  });

  it("points an incoming request at an export grant and an outgoing call at an import grant", () => {
    expect(A2A_INCOMING_GRANT_DIRECTION).toBe("export");
    expect(A2A_OUTGOING_GRANT_DIRECTION).toBe("import");
  });

  it("recognises its own members and nothing else", () => {
    for (const state of A2A_GRANT_STATES) {
      expect(isA2aGrantState(state)).toBe(true);
    }
    for (const direction of A2A_GRANT_DIRECTIONS) {
      expect(isA2aGrantDirection(direction)).toBe(true);
    }
    for (const value of ["", "approved", "ACTIVE", null, undefined, 1]) {
      expect(isA2aGrantState(value)).toBe(false);
      expect(isA2aGrantDirection(value)).toBe(false);
    }
  });
});

describe("the admission comparator", () => {
  it("admits only an active grant", () => {
    expect(isA2aGrantUsable("active")).toBe(true);
    expect(isA2aGrantUsable("pending")).toBe(false);
    expect(isA2aGrantUsable("revoked")).toBe(false);
  });

  it("denies anything it cannot read", () => {
    for (const value of [undefined, null, "", "Active", 1, {}]) {
      expect(isA2aGrantUsable(value)).toBe(false);
    }
  });
});
