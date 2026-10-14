import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { sessionIndexMarkAllRead } from "./session-index.js";
import { importChats } from "./store.js";

/**
 * "Mark all read" clears the scope the sidebar is showing, and since the cog
 * menu's Chats option that scope has a kinds axis: Lead is `chat`, Helpers is
 * `helper`, Scheduled runs is `scheduled`, and All sends no kinds. Marking
 * read what the person cannot see under their filter is how a helper thread
 * lost its unread mark from the Lead view.
 */
function chat(sessionKey: string, unread: number) {
  const timestamp = new Date(Date.UTC(2026, 8, 15, 12, 0, 0)).toISOString();
  importChats([
    {
      sessionKey,
      sessionId: `${sessionKey}-id`,
      agentId: "main",
      title: sessionKey,
      unreadAgentCount: unread,
      messageCount: 2,
      lastTextAt: timestamp,
      createdAt: timestamp,
      updatedAt: timestamp,
    },
  ]);
}

function unreadKeys(): string[] {
  return (
    getPlayerOneDb()
      .prepare("SELECT sessionKey FROM session_index WHERE unread = 1 OR unreadAgentCount > 0 ORDER BY sessionKey")
      .all() as Array<{ sessionKey: string }>
  ).map((row) => row.sessionKey);
}

beforeEach(() => {
  setPlayerOneDbPathForTests(":memory:");
  chat("agent:main:aa:lead-one", 2);
  chat("agent:main:aa:lead-two", 1);
  chat("agent:main:cron:nightly:run:2026-09-15", 3);
  chat("agent:main:aa:already-read", 0);
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
});

describe("session_index.mark_all_read follows the sidebar's kinds axis", () => {
  it("counts and clears only the kinds asked for", () => {
    expect(sessionIndexMarkAllRead({ kinds: ["chat"], dryRun: true })).toEqual({ count: 2, sessionKeys: [] });
    expect(sessionIndexMarkAllRead({ kinds: ["scheduled"], dryRun: true }).count).toBe(1);

    const cleared = sessionIndexMarkAllRead({ kinds: ["chat"] });
    expect(cleared.count).toBe(2);
    expect(cleared.sessionKeys.toSorted()).toEqual(["agent:main:aa:lead-one", "agent:main:aa:lead-two"]);
    // The scheduled run is outside the Lead view, so it keeps its mark.
    expect(unreadKeys()).toEqual(["agent:main:cron:nightly:run:2026-09-15"]);
  });

  it("clears every kind when no kinds are named, which is what All sends", () => {
    expect(sessionIndexMarkAllRead({ dryRun: true }).count).toBe(3);
    expect(sessionIndexMarkAllRead({ kinds: [] }).count).toBe(3);
    expect(unreadKeys()).toEqual([]);
  });

  it("ignores a kind it does not know rather than matching nothing by accident", () => {
    // A name outside the catalogue is dropped; with nothing left the scope is
    // every kind, the same as no kinds at all.
    expect(sessionIndexMarkAllRead({ kinds: ["nonsense" as never], dryRun: true }).count).toBe(3);
    expect(sessionIndexMarkAllRead({ kinds: ["nonsense" as never, "scheduled"], dryRun: true }).count).toBe(1);
  });
});
