import { describe, expect, it } from "vitest";
import { filterStoreBySessionId } from "./sessions-resolve.js";

describe("filterStoreBySessionId", () => {
  const store = {
    "agent:main:main": { sessionId: "11111111-1111-1111-1111-111111111111", updatedAt: 1 },
    "agent:claude:acp:child-1": {
      sessionId: "22222222-2222-2222-2222-222222222222",
      updatedAt: 2,
    },
    "agent:main:openai:x": { sessionId: "33333333-3333-3333-3333-333333333333", updatedAt: 3 },
  };

  it("matches by entry sessionId", () => {
    const candidates = filterStoreBySessionId(store, "22222222-2222-2222-2222-222222222222");
    expect(Object.keys(candidates)).toEqual(["agent:claude:acp:child-1"]);
  });

  it("matches by store key", () => {
    const candidates = filterStoreBySessionId(store, "agent:main:openai:x");
    expect(Object.keys(candidates)).toEqual(["agent:main:openai:x"]);
  });

  it("returns nothing for unknown ids (no substring matching)", () => {
    expect(Object.keys(filterStoreBySessionId(store, "2222"))).toEqual([]);
    expect(Object.keys(filterStoreBySessionId(store, "e2e-claude-sess"))).toEqual([]);
  });
});
