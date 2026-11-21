/**
 * The session check tells a definite no from a read that could not answer,
 * because only a definite no may end a seat key for good.
 */

import { describe, expect, it, vi } from "vitest";
import { SessionStoreUnavailableError, sessionStillExists } from "./holder.js";

describe("whether the seat key's session still exists", () => {
  it("is yes for an entry the lookup found, without asking the strict reader", () => {
    const strict = vi.fn(() => ({ state: "missing" as const }));
    expect(sessionStillExists({ sessionId: "s" }, strict)).toBe(true);
    expect(strict).not.toHaveBeenCalled();
  });

  it("is no only when the strict reader says the row is missing", () => {
    expect(sessionStillExists(undefined, () => ({ state: "missing" }))).toBe(false);
    expect(sessionStillExists(undefined, () => ({ state: "found" }))).toBe(true);
    expect(sessionStillExists(undefined, () => ({ state: "corrupt" }))).toBe(true);
  });

  it("throws, never answers no, when the store cannot be read (busy, locked, not yet open)", () => {
    expect(() => sessionStillExists(undefined, () => ({ state: "unavailable" }))).toThrow(SessionStoreUnavailableError);
    expect(() =>
      sessionStillExists(undefined, () => {
        throw new Error("SQLITE_BUSY");
      }),
    ).toThrow("SQLITE_BUSY");
  });
});
