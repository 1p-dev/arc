import { describe, expect, it } from "vitest";
import {
  chatRoute,
  entryNavigationKey,
  parseEntryNavigationTarget,
} from "@/components/assistant-ui/entry-navigation";

describe("entry navigation routes", () => {
  it("parses an exact entry id with an integer timestamp", () => {
    const target = parseEntryNavigationTarget(new URLSearchParams({
      at: "entry/with spaces",
      att: "1759320123456",
    }));

    expect(target).toEqual({
      kind: "entry",
      entryId: "entry/with spaces",
      entryTs: 1_759_320_123_456,
    });
    expect(entryNavigationKey(target)).toBe(
      "entry:entry/with spaces:1759320123456",
    );
  });

  it("turns a non-integer timestamp into an honest terminal state", () => {
    expect(parseEntryNavigationTarget(new URLSearchParams({
      at: "entry-1",
      att: "2026-08-02T10:00:00Z",
    }))).toEqual({
      kind: "gone",
      reason: "invalid_timestamp",
      entryId: "entry-1",
    });
  });

  it("builds the single chat route used by search and message actions", () => {
    expect(chatRoute("agent:main:chat-1", {
      entryId: "entry/with spaces",
      entryTs: 1_759_320_123_456,
    })).toBe(
      "/chat/agent/main/chat-1?at=entry%2Fwith+spaces&att=1759320123456",
    );
    expect(chatRoute("agent:main:chat-1")).toBe("/chat/agent/main/chat-1");
  });
});
