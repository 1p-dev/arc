/**
 * The sticky public marks fail closed when `1p.db` cannot be read (review of
 * audit item A3, round 2, N1): a reader takes every chat as public, while the
 * search index's lasting flag records no guess. The database and jail status
 * are stubbed at their seams.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../player-one-db/database.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../player-one-db/database.js")>()),
  getPlayerOneDb: () => {
    throw new Error("database is locked");
  },
}));
vi.mock("../agents/policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/policy/local-resource-principal.js")>()),
  isAgentJailed: () => false,
  readAgentJailStatus: () => "not_jailed" as const,
}));

import { isMarkedPublicChat, resetPublicChatMarksForTests, wasAgentEverPublic } from "./public-chat-marks.js";
import { isRecordedPublicChat, publicChatAccess } from "./public-chat.js";

afterEach(() => {
  resetPublicChatMarksForTests();
});

describe("an unreadable mark store", () => {
  it("makes a reader take a chat, and a transcript by file, as public", () => {
    expect(isMarkedPublicChat("agent:writer:aa:1")).toBe(true);
    expect(wasAgentEverPublic("writer")).toBe(true);
    expect(publicChatAccess({ requesterAgentId: "main", sessionKey: "agent:writer:aa:1", optIn: false })).toBe(
      "hidden",
    );
    expect(publicChatAccess({ requesterAgentId: "main", sessionKey: "agent:writer:aa:1", optIn: true })).toBe("fenced");
  });

  it("records no guess in the search index's flag", () => {
    expect(isMarkedPublicChat("agent:writer:aa:1", false)).toBe(false);
    expect(isRecordedPublicChat("agent:writer:aa:1")).toBe(false);
  });
});
