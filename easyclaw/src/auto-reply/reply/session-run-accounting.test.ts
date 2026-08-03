import { describe, expect, it } from "vitest";
import type { SessionEntry } from "../../config/sessions.js";
import { applyPersistedSessionUsage } from "./session-run-accounting.js";

describe("applyPersistedSessionUsage", () => {
  it("refreshes the captured entry and one-entry map for the next queued turn", () => {
    const sessionKey = "agent:main:main";
    const capturedEntry: SessionEntry = {
      sessionId: "session-1",
      updatedAt: 1,
      totalTokens: 100,
    };
    const sessionStore = { [sessionKey]: capturedEntry };
    const persistedEntry: SessionEntry = {
      ...capturedEntry,
      updatedAt: 2,
      totalTokens: 400,
      totalTokensFresh: true,
      lastCallOutputTokens: 20,
    };

    expect(
      applyPersistedSessionUsage({
        persistedEntry,
        capturedEntry,
        sessionStore,
        sessionKey,
      }),
    ).toBe(persistedEntry);
    expect(capturedEntry).toMatchObject({
      updatedAt: 2,
      totalTokens: 400,
      lastCallOutputTokens: 20,
    });
    expect(sessionStore[sessionKey]).toBe(persistedEntry);
  });
});
