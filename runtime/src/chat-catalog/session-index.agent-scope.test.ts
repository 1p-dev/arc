import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  sessionIndexCount,
  sessionIndexList,
  sessionIndexMarkAllRead,
  sessionIndexOnStart,
  sessionIndexSearch,
  sessionIndexSetHarnessMode,
  sessionIndexSetLineage,
} from "./session-index.js";

/**
 * The chats an external coding harness runs for an agent are helpers whose own
 * agent is the harness (`claude`, `codex`): not an agent the sidebar can select,
 * and hidden from the Lead view as helpers are. Scoped to the agent that
 * started them, the Helpers view must hold them (operator, 2026-11-13: the
 * harness chats "are not showing up in a session history").
 */
const LEAD = "agent:main:aa:lead";
const OTHER_LEAD = "agent:coder:aa:other-lead";

function start(
  sessionKey: string,
  lineage: { rootKey: string; depth: number; leadKey: string | null },
  harnessMode?: "persistent" | "oneshot",
) {
  sessionIndexOnStart({ sessionKey, sessionId: `${sessionKey}-id`, lineage, harnessMode });
}

beforeEach(() => {
  setPlayerOneDbPathForTests(":memory:");
  start(LEAD, { rootKey: LEAD, depth: 0, leadKey: null });
  start(OTHER_LEAD, { rootKey: OTHER_LEAD, depth: 0, leadKey: null });
  start("agent:claude:acp:one", { rootKey: LEAD, depth: 1, leadKey: LEAD }, "oneshot");
  start("agent:main:subagent:two", { rootKey: LEAD, depth: 1, leadKey: LEAD });
  start("agent:codex:acp:three", { rootKey: OTHER_LEAD, depth: 1, leadKey: OTHER_LEAD }, "oneshot");
  start("agent:claude:acp:typed", { rootKey: LEAD, depth: 1, leadKey: LEAD }, "persistent");
  start("agent:codex:acp:typed-other", { rootKey: OTHER_LEAD, depth: 1, leadKey: OTHER_LEAD }, "persistent");
  // A lead whose agent id holds a LIKE wildcard, and one that only matches it as a pattern.
  start("agent:a_b:aa:lead", { rootKey: "agent:a_b:aa:lead", depth: 0, leadKey: null });
  start("agent:axb:aa:lead", { rootKey: "agent:axb:aa:lead", depth: 0, leadKey: null });
  start("agent:claude:acp:under-a_b", { rootKey: "agent:a_b:aa:lead", depth: 1, leadKey: "agent:a_b:aa:lead" });
  start("agent:claude:acp:under-axb", { rootKey: "agent:axb:aa:lead", depth: 1, leadKey: "agent:axb:aa:lead" });
  const db = getPlayerOneDb();
  db.prepare("UPDATE session_index SET title = 'coding task', unreadAgentCount = 1 WHERE sessionKey IN (?, ?, ?)").run(
    "agent:claude:acp:one",
    "agent:main:subagent:two",
    "agent:codex:acp:three",
  );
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
    expect(keys({ agentId: "claude", kinds: ["helper"] })).toEqual([
      "agent:claude:acp:one",
      "agent:claude:acp:under-a_b",
      "agent:claude:acp:under-axb",
    ]);
  });

  it("treats a LIKE wildcard in an agent id as the character it is", () => {
    expect(keys({ agentId: "a_b", kinds: ["helper"] })).toEqual(["agent:claude:acp:under-a_b"]);
  });

  it("searches, counts and marks read the same scope", () => {
    expect(
      sessionIndexSearch("coding", { agentId: "main", kinds: ["helper"] })
        .map((row) => row.sessionKey)
        .toSorted(),
    ).toEqual(["agent:claude:acp:one", "agent:main:subagent:two"]);
    expect(sessionIndexMarkAllRead({ agentId: "main", kinds: ["helper"], dryRun: true }).count).toBe(2);
    expect(sessionIndexMarkAllRead({ agentId: "coder", kinds: ["helper"], dryRun: true }).count).toBe(1);
  });

  it("counts what it lists", () => {
    expect(sessionIndexCount({ agentId: "main", kinds: ["helper"] })).toBe(2);
  });

  it("leaves the scheduled, flow and API views on the agent's own chats", () => {
    expect(keys({ agentId: "main", kinds: ["scheduled"] })).toEqual([]);
    expect(keys({ agentId: "claude", kinds: ["api"] })).toEqual([]);
  });
});

describe("harness chats in the default view", () => {
  it("lists a harness chat the operator can type into, under the agent whose chat started it", () => {
    expect(keys({ agentId: "main", kinds: ["chat"] })).toEqual([LEAD, "agent:claude:acp:typed"].toSorted());
    expect(keys({ agentId: "coder", kinds: ["chat"] })).toEqual([OTHER_LEAD, "agent:codex:acp:typed-other"].toSorted());
  });

  it("does not list a one-shot harness task there: it stays a helper", () => {
    expect(keys({ agentId: "main", kinds: ["chat"] })).not.toContain("agent:claude:acp:one");
    expect(keys({ agentId: "main", kinds: ["helper"] })).toContain("agent:claude:acp:one");
  });

  it("keeps a typed-into harness chat out of the Helpers view, and a helper of any other kind in it", () => {
    expect(keys({ agentId: "main", kinds: ["helper"] })).toEqual(["agent:claude:acp:one", "agent:main:subagent:two"]);
  });

  it("holds it in All as well, and under its own harness agent", () => {
    expect(keys({ agentId: "main" })).toEqual(
      [LEAD, "agent:claude:acp:typed", "agent:claude:acp:one", "agent:main:subagent:two"].toSorted(),
    );
    expect(keys({ agentId: "claude", kinds: ["chat"] })).toEqual(["agent:claude:acp:typed"]);
  });

  it("lists every agent's chats when no agent is picked", () => {
    expect(keys({ kinds: ["chat"] })).toContain("agent:codex:acp:typed-other");
    expect(keys({ kinds: ["chat"] })).not.toContain("agent:codex:acp:three");
  });

  it("counts what it lists", () => {
    expect(sessionIndexCount({ agentId: "main", kinds: ["chat"] })).toBe(2);
  });

  it("keeps the mode across the next session start, which carries none", () => {
    start("agent:claude:acp:typed", { rootKey: LEAD, depth: 1, leadKey: LEAD });
    expect(keys({ agentId: "main", kinds: ["chat"] })).toContain("agent:claude:acp:typed");
  });

  it("files a chat as a chat when the mode is recorded after its lineage", () => {
    start("agent:claude:acp:late", { rootKey: LEAD, depth: 1, leadKey: LEAD });
    expect(keys({ agentId: "main", kinds: ["chat"] })).not.toContain("agent:claude:acp:late");
    sessionIndexSetHarnessMode("agent:claude:acp:late", "persistent");
    expect(keys({ agentId: "main", kinds: ["chat"] })).toContain("agent:claude:acp:late");
  });

  it("files it right when the mode is recorded before the row and its lineage exist", () => {
    sessionIndexSetHarnessMode("agent:claude:acp:early", "persistent");
    sessionIndexSetLineage("agent:claude:acp:early", { leadKey: LEAD, rootKey: LEAD, depth: 1 });
    expect(keys({ agentId: "main", kinds: ["chat"] })).toContain("agent:claude:acp:early");
  });
});

/**
 * A harness agent (`arc-coder`, run on Claude Code) is an agent of its own: its chats are keyed by it
 * (`agent:arc-coder:acp:<uuid>`), so they list under it and not under the agent whose chat started them,
 * also after a manager takes them over (the team root stays the starter's chat). The harness's own chats
 * above (`agent:claude:acp:*`) have no agent to list under, which is why they follow their starter.
 */
describe("a harness agent's chats", () => {
  const MANAGER = "agent:manager:subagent:mgr";
  const TYPED = "agent:arc-coder:acp:typed";
  const ONCE = "agent:arc-coder:acp:once";
  const LOOKALIKE = "agent:claude-reviewer:acp:typed";

  beforeEach(() => {
    start(MANAGER, { rootKey: LEAD, depth: 1, leadKey: LEAD });
    start(TYPED, { rootKey: LEAD, depth: 2, leadKey: MANAGER }, "persistent");
    start(ONCE, { rootKey: LEAD, depth: 1, leadKey: LEAD }, "oneshot");
    start(LOOKALIKE, { rootKey: LEAD, depth: 1, leadKey: LEAD }, "persistent");
  });

  it("lists a chat the operator can type into under its own agent only", () => {
    expect(keys({ agentId: "arc-coder", kinds: ["chat"] })).toEqual([TYPED]);
    expect(keys({ agentId: "main", kinds: ["chat"] })).not.toContain(TYPED);
    expect(keys({ agentId: "manager", kinds: ["chat"] })).not.toContain(TYPED);
  });

  it("does the same in All, and leaves the starter's own chats and the harness's chats where they were", () => {
    expect(keys({ agentId: "arc-coder" })).toEqual([ONCE, TYPED].toSorted());
    expect(keys({ agentId: "main" })).toEqual(
      [LEAD, "agent:claude:acp:typed", "agent:claude:acp:one", "agent:main:subagent:two"].toSorted(),
    );
  });

  it("keeps a one-shot task a helper of the chat that started it, and of its own agent", () => {
    expect(keys({ agentId: "main", kinds: ["helper"] })).toEqual(
      [ONCE, MANAGER, "agent:claude:acp:one", "agent:main:subagent:two"].toSorted(),
    );
    expect(keys({ agentId: "arc-coder", kinds: ["helper"] })).toEqual([ONCE]);
  });

  it("takes an agent whose id only starts with a harness id for the agent it is", () => {
    expect(keys({ agentId: "claude-reviewer", kinds: ["chat"] })).toEqual([LOOKALIKE]);
    expect(keys({ agentId: "main", kinds: ["chat"] })).not.toContain(LOOKALIKE);
    expect(keys({ agentId: "claude", kinds: ["chat"] })).toEqual(["agent:claude:acp:typed"]);
  });

  it("counts, searches and marks read what it lists", () => {
    expect(sessionIndexCount({ agentId: "main", kinds: ["chat"] })).toBe(2);
    expect(sessionIndexCount({ agentId: "arc-coder", kinds: ["chat"] })).toBe(1);
    const db = getPlayerOneDb();
    db.prepare("UPDATE session_index SET title = 'harness agent task', unreadAgentCount = 1 WHERE sessionKey = ?").run(
      TYPED,
    );
    expect(sessionIndexSearch("harness agent", { agentId: "main", kinds: ["chat"] })).toEqual([]);
    expect(
      sessionIndexSearch("harness agent", { agentId: "arc-coder", kinds: ["chat"] }).map((row) => row.sessionKey),
    ).toEqual([TYPED]);
    expect(sessionIndexMarkAllRead({ agentId: "main", kinds: ["chat"], dryRun: true }).count).toBe(0);
    expect(sessionIndexMarkAllRead({ agentId: "arc-coder", kinds: ["chat"], dryRun: true }).count).toBe(1);
  });
});
