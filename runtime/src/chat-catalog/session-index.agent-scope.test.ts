import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { sessionIndexCount, sessionIndexList, sessionIndexOnStart } from "./session-index.js";

/**
 * The chats an external coding harness runs for an agent are helpers whose own
 * agent is the harness (`claude`, `codex`): not an agent the sidebar can select,
 * and hidden from the Lead view as helpers are. Scoped to the agent that
 * started them, the Helpers view must hold them (operator, 2026-11-13: the
 * harness chats "are not showing up in a session history").
 */
const LEAD = "agent:main:aa:lead";
const OTHER_LEAD = "agent:coder:aa:other-lead";

function start(sessionKey: string, lineage: { rootKey: string; depth: number; leadKey: string | null }) {
  sessionIndexOnStart({ sessionKey, sessionId: `${sessionKey}-id`, lineage });
}

beforeEach(() => {
  setPlayerOneDbPathForTests(":memory:");
  start(LEAD, { rootKey: LEAD, depth: 0, leadKey: null });
  start(OTHER_LEAD, { rootKey: OTHER_LEAD, depth: 0, leadKey: null });
  start("agent:claude:acp:one", { rootKey: LEAD, depth: 1, leadKey: LEAD });
  start("agent:main:subagent:two", { rootKey: LEAD, depth: 1, leadKey: LEAD });
  start("agent:codex:acp:three", { rootKey: OTHER_LEAD, depth: 1, leadKey: OTHER_LEAD });
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
});

const keys = (opts: Parameters<typeof sessionIndexList>[0]) =>
  sessionIndexList(opts)
    .map((row) => row.sessionKey)
    .toSorted();

describe("the agent scope of the Helpers view", () => {
  it("holds the helpers the agent's chats started, whatever agent runs them", () => {
    expect(keys({ agentId: "main", kinds: ["helper"] })).toEqual(["agent:claude:acp:one", "agent:main:subagent:two"]);
    expect(keys({ agentId: "coder", kinds: ["helper"] })).toEqual(["agent:codex:acp:three"]);
  });

  it("still holds a helper under its own agent", () => {
    expect(keys({ agentId: "claude", kinds: ["helper"] })).toEqual(["agent:claude:acp:one"]);
  });

  it("counts what it lists", () => {
    expect(sessionIndexCount({ agentId: "main", kinds: ["helper"] })).toBe(2);
  });

  it("leaves every other view on the agent's own chats", () => {
    expect(keys({ agentId: "main", kinds: ["chat"] })).toEqual([LEAD]);
    expect(keys({ agentId: "main" })).toEqual([LEAD, "agent:main:subagent:two"].toSorted());
  });
});
