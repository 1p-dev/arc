import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { sessionIndexActivityPage, type SessionIndexActivityRow } from "./session-index.js";
import { importChats } from "./store.js";

/**
 * An agent's chats by last activity, a page at a time, for the jailed upload
 * eviction (`agents/sandbox/chat-upload-eviction.ts`): every row exactly once,
 * newest first, ties broken by key, other agents' rows never.
 */
function chat(sessionKey: string, agentId: string, updatedAt: string) {
  importChats([{ sessionKey, sessionId: `${sessionKey}-id`, agentId, createdAt: updatedAt, updatedAt }]);
}

beforeEach(() => {
  setPlayerOneDbPathForTests(":memory:");
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
});

describe("an agent's chats by last activity", () => {
  it("pages through every row once, newest first, with ties in key order", () => {
    chat("agent:visitors:telegram:direct:1", "visitors", "2026-10-01T00:00:00.000Z");
    chat("agent:visitors:telegram:direct:2", "visitors", "2026-10-03T00:00:00.000Z");
    chat("agent:visitors:telegram:direct:3", "visitors", "2026-10-03T00:00:00.000Z");
    chat("agent:visitors:telegram:direct:4", "visitors", "2026-10-03T00:00:00.000Z");
    chat("agent:visitors:telegram:direct:5", "visitors", "2026-10-19T00:00:00.000Z");
    chat("agent:main:telegram:direct:6", "main", "2026-10-10T00:00:00.000Z");

    const seen: SessionIndexActivityRow[] = [];
    let before: SessionIndexActivityRow | undefined;
    for (let page = 0; page < 10; page++) {
      const rows = sessionIndexActivityPage({ agentId: "visitors", limit: 2, ...(before ? { before } : {}) });
      seen.push(...rows);
      before = rows.at(-1);
      if (rows.length < 2) {
        break;
      }
    }

    expect(seen.map((row) => row.sessionKey.split(":").at(-1))).toEqual(["5", "4", "3", "2", "1"]);
    expect(seen[0]).toEqual({ sessionKey: "agent:visitors:telegram:direct:5", updatedAt: "2026-10-19T00:00:00.000Z" });
  });
});
