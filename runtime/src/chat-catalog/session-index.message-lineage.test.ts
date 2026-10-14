import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { sessionIndexOnMessage, sessionIndexSetLineage } from "./session-index.js";

/**
 * The `message` change event names the lead a chat belongs to, so the team
 * view in the UI can tell a helper spawned for the open chat from every other
 * chat's traffic without a request per event. The lineage comes from the read
 * the title decision already makes; nothing here adds a statement.
 */
const LEAD = "agent:main:aa:lead";
const HELPER = "agent:general:subagent:helper-1";

beforeEach(() => {
  setPlayerOneDbPathForTests(":memory:");
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
});

describe("sessionIndexOnMessage hands back the row's lineage", () => {
  it("names the lead and root a helper's message belongs to", () => {
    sessionIndexSetLineage(HELPER, { leadKey: LEAD, rootKey: LEAD, depth: 1 });
    const result = sessionIndexOnMessage({ sessionKey: HELPER, text: "Summarise the thread", role: "user" });
    expect(result).toMatchObject({ leadKey: LEAD, rootKey: LEAD });
    expect(result.titleCandidate).toBeTruthy();
  });

  it("answers no lineage for an unstamped chat, and for an internal entry it makes no read for", () => {
    expect(sessionIndexOnMessage({ sessionKey: LEAD, text: "hello", role: "user" })).toMatchObject({
      leadKey: null,
      rootKey: null,
    });
    sessionIndexSetLineage(HELPER, { leadKey: LEAD, rootKey: LEAD, depth: 1 });
    expect(sessionIndexOnMessage({ sessionKey: HELPER, text: "call started", role: "user", internal: true })).toEqual({
      titleCandidate: null,
      leadKey: null,
      rootKey: null,
    });
  });
});
