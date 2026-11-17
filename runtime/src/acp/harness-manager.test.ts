import { describe, expect, it } from "vitest";
import type { SessionEntry } from "../config/sessions/types.js";
import type { TeamChatRecord } from "../sessions/team-chat.js";
import { buildTeamChatModelText } from "../sessions/team-chat.js";
import { inputFromHarnessManager, teamChatFromHarnessManager } from "./harness-manager.js";

/**
 * "From your manager" is a claim of standing, so it is made only for the one
 * session the receiver reports to. Any session of an arc may message any other
 * (Frank, 2026-11-17), and none of that widens whose words are a manager's:
 * a sibling, a manager in another division, the manager above its own manager
 * and a worker below all reach a harness as the teammates they are.
 */

const MANAGER = "agent:main:subagent:mgr-a";
const ABOVE = "agent:main:main";
const SIBLING = "agent:worker:subagent:w-a2";
const OTHER_DIVISION_MANAGER = "agent:main:subagent:mgr-b";
const HARNESS = "agent:claude:acp:11111111-1111-1111-1111-111111111111";

const harness = (lead: Pick<SessionEntry, "reportsTo" | "spawnedBy">): SessionEntry =>
  ({ sessionId: "s-harness", updatedAt: 1, ...lead }) as SessionEntry;

const rows: Record<string, Partial<SessionEntry>> = {
  [MANAGER]: { label: "Division A" },
  [OTHER_DIVISION_MANAGER]: { label: "Division B" },
};
const readEntry = (key: string) => rows[key] as SessionEntry | undefined;

function record(from: string, extra: Partial<TeamChatRecord> = {}): TeamChatRecord {
  return {
    threadId: "thread-1",
    fromAgentId: from.split(":")[1] ?? "main",
    fromSessionKey: from,
    toAgentId: "claude",
    toSessionKey: HARNESS,
    deliveryMode: "wake",
    direction: "incoming",
    ...extra,
  };
}

const named = (entry: SessionEntry, from: string, extra?: Partial<TeamChatRecord>) =>
  teamChatFromHarnessManager({ entry, record: record(from, extra), readEntry });

describe("the manager tag on a team-chat message to a harness", () => {
  const entry = harness({ spawnedBy: MANAGER });

  it("names the manager the harness reports to", () => {
    expect(named(entry, MANAGER)).toBe("Division A");
  });

  it.each([
    ["a sibling under the same manager", SIBLING],
    ["a manager in another division", OTHER_DIVISION_MANAGER],
    ["the manager above its own manager", ABOVE],
  ])("is not made for %s", (_who, from) => {
    expect(named(entry, from)).toBeUndefined();
  });

  it("is not made for a sender on another instance, even one claiming the manager's key", () => {
    const remote = named(entry, MANAGER, {
      remoteAuthor: { kind: "agent", peerId: "peer-1", displayName: "Someone" },
    });
    expect(remote).toBeUndefined();
  });

  it("is not made for the harness's own outgoing record", () => {
    expect(named(entry, MANAGER, { direction: "outgoing" })).toBeUndefined();
  });

  it("follows the place the harness reports to now: after a move, the new manager and not the one that started it", () => {
    const moved = harness({ spawnedBy: MANAGER, reportsTo: OTHER_DIVISION_MANAGER });
    expect(named(moved, OTHER_DIVISION_MANAGER)).toBe("Division B");
    expect(named(moved, MANAGER)).toBeUndefined();
  });

  it("is not made for a harness whose row names no lead", () => {
    expect(named({ sessionId: "s", updatedAt: 1 } as SessionEntry, MANAGER)).toBeUndefined();
  });

  it("puts the tag in the model's copy for the manager, and the teammate tag for a sibling", () => {
    const manager = buildTeamChatModelText("Run the suite", record(MANAGER), {
      fromManager: named(entry, MANAGER),
    });
    expect(manager).toContain(
      '[From your manager "Division A", who started you and directs this work. Not the operator.]',
    );

    const sibling = buildTeamChatModelText("Run the suite", record(SIBLING), {
      fromManager: named(entry, SIBLING),
    });
    expect(sibling).not.toContain("From your manager");
    expect(sibling).toContain('[Team chat: message from agent "worker", not the operator]');
    // Who sent it stays in the metadata line, so the harness can answer the right session.
    expect(sibling).toContain(`fromSessionKey=${SIBLING}`);
  });
});

describe("the manager tag on a message to a harness outside team chat", () => {
  const entry = harness({ spawnedBy: MANAGER });
  const from = (sourceSessionKey: string) =>
    inputFromHarnessManager({
      entry,
      provenance: { kind: "inter_session", sourceSessionKey } as never,
      readEntry,
    });

  it("is made for the manager's steer and no one else's", () => {
    expect(from(MANAGER)).toBe("Division A");
    expect(from(SIBLING)).toBeUndefined();
    expect(from(OTHER_DIVISION_MANAGER)).toBeUndefined();
    expect(from(ABOVE)).toBeUndefined();
  });

  it("is not made for a message with no sender session", () => {
    expect(
      inputFromHarnessManager({ entry, provenance: { kind: "internal_system" } as never, readEntry }),
    ).toBeUndefined();
    expect(inputFromHarnessManager({ entry, provenance: undefined, readEntry })).toBeUndefined();
  });
});
