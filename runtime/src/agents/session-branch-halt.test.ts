import { describe, expect, it, vi } from "vitest";
import type { TaggedLogger } from "../logging/tagged-log.js";
import type { SessionTreeNode } from "../sessions/session-subtree.js";
import { buildManagerStopNotice, haltSessionBranch, type BranchHaltDeps } from "./session-branch-halt.js";

const LEAD = "agent:main:subagent:a2a-notes-lead";
const WORKER = "agent:main:subagent:a2a-nl-reading";
const DONE = "agent:main:subagent:a2a-nl-zettel";
const HARNESS = "agent:codex:acp:harness";
const UNDER_HARNESS = "agent:main:subagent:a2a-under-harness";
const STALE = "agent:main:subagent:a2a-stale";
const STOPPED_AT = Date.UTC(2026, 10, 10, 4, 9, 31);

const node = (key: string, kind: SessionTreeNode["kind"] = "subagent"): SessionTreeNode =>
  ({ key, kind, depth: 1, parentKey: LEAD, state: "idle" }) as SessionTreeNode;

const quietLog = (): TaggedLogger => ({ info: vi.fn(), warn: vi.fn() }) as unknown as TaggedLogger;

function harness(overrides: Partial<BranchHaltDeps> = {}) {
  const cancelled: string[] = [];
  const recorded: Array<{ sessionKey: string; text: string; idempotencyKey: string }> = [];
  const deps: BranchHaltDeps = {
    cancelWakes: async (key) => {
      cancelled.push(key);
      return [`timer-of-${key}`];
    },
    recordStop: async (params) => {
      recorded.push(params);
    },
    // The listing names a stale row the stored links do not put below LEAD.
    listBelow: () => [
      [node(WORKER), node(DONE), node(HARNESS, "acp")],
      [node(UNDER_HARNESS), node(STALE)],
    ],
    belowCheck: () => (key) => key !== STALE,
    log: quietLog(),
    ...overrides,
  };
  return { deps, cancelled, recorded };
}

describe("a manager's stop halts its branch", () => {
  // Arc run 1: the halted manager was idle, so the stop reached nothing of it,
  // and its own timer woke it to finish the cancelled work.
  it("halts the stopped session and every session proved below it, idle ones included", async () => {
    const { deps, cancelled, recorded } = harness();
    const result = await haltSessionBranch({
      sessionKey: LEAD,
      includeSelf: true,
      stoppedBy: "main",
      stoppedAtMs: STOPPED_AT,
      deps,
    });

    expect(result.halted).toEqual([LEAD, WORKER, DONE, UNDER_HARNESS]);
    expect(cancelled).toEqual([LEAD, WORKER, DONE, UNDER_HARNESS]);
    expect(result.wakesCancelled).toBe(4);
    expect(recorded.map((entry) => entry.sessionKey)).toEqual([LEAD, WORKER, DONE, UNDER_HARNESS]);
    expect(recorded[0]).toEqual({
      sessionKey: LEAD,
      text: buildManagerStopNotice({ stoppedBy: "main", stoppedAtMs: STOPPED_AT }),
      idempotencyKey: `manager-stop:${LEAD}:${STOPPED_AT}`,
    });
  });

  // Hostile: a row claiming a place in the branch, a harness whose turn a stop
  // leaves, and anything outside the branch keep their wakes and hear nothing.
  it("leaves a stale row, a coding harness and everything outside the branch untouched", async () => {
    const { deps, cancelled, recorded } = harness();
    await haltSessionBranch({ sessionKey: LEAD, includeSelf: true, stoppedBy: "main", stoppedAtMs: STOPPED_AT, deps });

    for (const key of [STALE, HARNESS, "agent:main:aa:main-chat"]) {
      expect(cancelled, key).not.toContain(key);
      expect(
        recorded.map((entry) => entry.sessionKey),
        key,
      ).not.toContain(key);
    }
  });

  it("leaves a stopped harness itself when told to, and halts what is below it", async () => {
    const { deps, cancelled } = harness();
    await haltSessionBranch({
      sessionKey: HARNESS,
      includeSelf: false,
      stoppedBy: "main",
      stoppedAtMs: STOPPED_AT,
      deps,
    });
    expect(cancelled).not.toContain(HARNESS);
    expect(cancelled).toContain(WORKER);
  });

  it("goes on past a session it cannot halt, and says which", async () => {
    const { deps, recorded } = harness({
      cancelWakes: async (key) => {
        if (key === WORKER) {
          throw new Error("scheduler unavailable");
        }
        return [];
      },
    });
    const result = await haltSessionBranch({
      sessionKey: LEAD,
      includeSelf: true,
      stoppedBy: "main",
      stoppedAtMs: STOPPED_AT,
      deps,
    });
    expect(result.failed).toEqual([WORKER]);
    expect(result.halted).toEqual([LEAD, DONE, UNDER_HARNESS]);
    expect(recorded.map((entry) => entry.sessionKey)).toEqual([LEAD, DONE, UNDER_HARNESS]);
  });

  it("still halts the stopped session when the branch cannot be read", async () => {
    const { deps, cancelled } = harness({
      listBelow: () => {
        throw new Error("catalogue locked");
      },
    });
    const result = await haltSessionBranch({
      sessionKey: LEAD,
      includeSelf: true,
      stoppedBy: "main",
      stoppedAtMs: STOPPED_AT,
      deps,
    });
    expect(cancelled).toEqual([LEAD]);
    expect(result.failed).toEqual([LEAD]);
  });
});

describe("the stop notice", () => {
  it("names the manager and the time, and says only the manager resumes the work", () => {
    const text = buildManagerStopNotice({ stoppedBy: "notes-lead", stoppedAtMs: STOPPED_AT });
    expect(text).toContain("notes-lead");
    expect(text).toContain("2026-11-10T04:09:31.000Z");
    expect(text).toContain("until your manager tells you to resume");
    expect(text).toContain("a timer or callback that wakes you does not");
  });
});
