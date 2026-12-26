import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { sessionIndexList, sessionIndexOnStart } from "./session-index.js";

/** Chats of the dashboard, oldest first, and then more newer ones of other kinds than the page holds. */
const DASHBOARD = ["agent:main:main", "agent:main:aa:one", "agent:helper:dashboard:two", "agent:main:webchat:three"];
const OTHERS = [
  "agent:passthrough:openai:call",
  "agent:main:sleep:night",
  "agent:main:telegram:bot:direct:4155550100",
  "agent:claude:acp:task",
  "agent:main:cron:job",
];

beforeEach(() => {
  setPlayerOneDbPathForTests(":memory:");
  const stamp = getPlayerOneDb().prepare("UPDATE session_index SET updatedAt = ? WHERE sessionKey = ?");
  [...DASHBOARD, ...OTHERS].forEach((sessionKey, at) => {
    sessionIndexOnStart({
      sessionKey,
      sessionId: `s-${at}`,
      lineage: { rootKey: sessionKey, depth: 0, leadKey: null },
    });
    stamp.run(new Date(Date.UTC(2026, 0, 1, 0, at)).toISOString(), sessionKey);
  });
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
});

const keys = (opts: Parameters<typeof sessionIndexList>[0]) => sessionIndexList(opts).map((row) => row.sessionKey);

describe("a page of the dashboard's own chats", () => {
  it("holds them newest first, however many newer chats of other kinds there are", () => {
    const page = { orderBy: "updatedAt", limit: DASHBOARD.length } as const;
    expect(keys(page).filter((key) => DASHBOARD.includes(key))).toEqual([]);
    expect(keys({ ...page, dashboardKeysOnly: true })).toEqual(DASHBOARD.toReversed());
  });

  it("narrows with the other filters", () => {
    getPlayerOneDb()
      .prepare("UPDATE session_index SET isPinned = 1 WHERE sessionKey IN (?, ?)")
      .run("agent:main:aa:one", "agent:main:sleep:night");
    expect(keys({ dashboardKeysOnly: true, isPinned: true })).toEqual(["agent:main:aa:one"]);
    expect(keys({ dashboardKeysOnly: true, agentId: "helper" })).toEqual(["agent:helper:dashboard:two"]);
  });
});
