import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { ArcMovePlan } from "../../sessions/arc-move.js";

/**
 * Frank, 2026-11-17: in test 3 the old manager's five workers appeared nowhere
 * in its replacement's view of the tree. The sessions that reported to a
 * position's last holder come under the session that took it over, each moved
 * by the move lane's own writer and told once. The writer and its follow-up
 * are stood in here; their own tests are the move lane's (arc-move.test.ts,
 * teammate-move.test.ts).
 */

const OLD = "agent:main:subagent:old-lead";
const NEW = "agent:main:subagent:new-lead";
const MANAGER = "agent:main:subagent:manager";
const TOP = "agent:main:main";
const W1 = "agent:main:subagent:w1";
const W2 = "agent:coder:subagent:w2";
const UNDER_W1 = "agent:main:subagent:w1-helper";

const rows: Record<string, Partial<SessionEntry>> = {
  [TOP]: {},
  [MANAGER]: { spawnedBy: TOP },
  [NEW]: { spawnedBy: MANAGER },
  [W1]: { label: "notes-w1", arcTeam: "div-notes", role: "worker", spawnedBy: OLD },
  [W2]: { spawnedBy: OLD },
};

const moves = vi.hoisted(() => ({
  queued: 0,
  written: [] as Array<{ plan: ArcMovePlan; rootKey: string; branch: unknown[] }>,
  followed: [] as Array<{ done: unknown; key: string }>,
  refuse: new Set<string>(),
  followFails: new Set<string>(),
  throwsAfterRow: new Set<string>(),
}));

vi.mock("../../sessions/arc-move-store.js", () => ({
  runArcMoveSerially: async <T>(work: () => Promise<T>) => {
    moves.queued += 1;
    return await work();
  },
  readArcBranch: (key: string) =>
    key === OLD
      ? [
          { key: W1, parentKey: OLD, depth: 1, divisionsLed: [] },
          { key: UNDER_W1, parentKey: W1, depth: 2, divisionsLed: [] },
          { key: W2, parentKey: OLD, depth: 1, divisionsLed: [] },
        ]
      : key === W1
        ? [{ key: UNDER_W1, parentKey: W1, depth: 1, divisionsLed: [] }]
        : [],
  writeArcMove: async (params: { plan: ArcMovePlan; rootKey: string; branch: unknown[] }) => {
    if (moves.refuse.has(params.plan.sessionKey)) {
      return false;
    }
    if (moves.throwsAfterRow.has(params.plan.sessionKey)) {
      // The row is written first, then the rest fails.
      rows[params.plan.sessionKey] = { ...rows[params.plan.sessionKey], reportsTo: params.plan.to.manager };
      throw new Error("catalogue is locked");
    }
    moves.written.push(params);
    return true;
  },
}));
vi.mock("./teammate-move.js", () => ({
  followArcMove: async (done: { plan: ArcMovePlan }, key: string) => {
    if (moves.followFails.has(done.plan.sessionKey)) {
      throw new Error("lane is draining");
    }
    moves.followed.push({ done, key });
    return { status: "moved" };
  },
}));
vi.mock("../../gateway/session-utils.lookup.js", () => ({
  loadSessionEntry: (key: string) => ({ entry: rows[key] }),
}));
vi.mock("../../sessions/session-lineage-stamp.js", () => ({
  readLeadEntryFromStore: (key: string) => rows[key],
}));

const { repointPositionReports } = await import("./position-reports.js");

const checks = { below: new Set<string>(), projects: new Map<string, string>(), closed: false };

const repoint = () =>
  repointPositionReports({
    fromKey: OLD,
    toKey: NEW,
    idempotencyKey: "start-1",
    deps: {
      isBelow: (ancestorKey, sessionKey) => checks.below.has(`${ancestorKey}>${sessionKey}`),
      projectOf: (sessionKey) => checks.projects.get(sessionKey),
      isClosed: () => checks.closed,
    },
  });

beforeEach(() => {
  moves.queued = 0;
  moves.written = [];
  moves.followed = [];
  moves.refuse = new Set();
  moves.followFails = new Set();
  moves.throwsAfterRow = new Set();
  checks.below = new Set();
  checks.projects = new Map();
  checks.closed = false;
  rows[W2] = { spawnedBy: OLD };
});

describe("repointPositionReports: the old holder's reports come under the new one", () => {
  it("moves each direct report, keeping its division and role, and tells each once, in the move queue", async () => {
    const result = await repoint();

    expect(result).toEqual({
      moved: [{ sessionKey: W1, label: "notes-w1" }, { sessionKey: W2 }],
      notMoved: [],
    });
    expect(moves.queued).toBe(1);
    expect(moves.written.map(({ plan }) => plan)).toEqual([
      {
        sessionKey: W1,
        from: { manager: OLD, division: "div-notes" },
        to: { manager: NEW, division: "div-notes" },
        role: "worker",
        depth: 3,
      },
      { sessionKey: W2, from: { manager: OLD, division: null }, to: { manager: NEW, division: null }, depth: 3 },
    ]);
    expect(moves.written[0]).toMatchObject({ rootKey: TOP, branch: [{ key: UNDER_W1 }] });
    // The session below a report keeps its own manager: only the direct reports move.
    expect(moves.written.map(({ plan }) => plan.sessionKey)).not.toContain(UNDER_W1);
    expect(moves.followed.map(({ key }) => key)).toEqual([`start-1:${W1}`, `start-1:${W2}`]);
  });

  it("names a report that moved meanwhile as not moved, and tells it nothing", async () => {
    moves.refuse.add(W2);
    const result = await repoint();

    expect(result).toEqual({ moved: [{ sessionKey: W1, label: "notes-w1" }], notMoved: [{ sessionKey: W2 }] });
    expect(moves.followed.map(({ key }) => key)).toEqual([`start-1:${W1}`]);
  });

  it("counts a report whose move was written as moved, even when its notice could not be written", async () => {
    moves.followFails.add(W1);
    const result = await repoint();

    expect(result.moved.map((report) => report.sessionKey)).toEqual([W1, W2]);
    expect(result.notMoved).toEqual([]);
  });

  it("counts a report as moved when its row moved though the rest of the move failed", async () => {
    moves.throwsAfterRow.add(W2);
    const result = await repoint();

    expect(result.moved.map((report) => report.sessionKey)).toEqual([W1, W2]);
  });

  it("does not restamp the branch below a report that keeps its depth and root", async () => {
    rows[W2] = { ...rows[W2], spawnDepth: 3, rootSessionKey: TOP };
    await repoint();

    expect(moves.written.find(({ plan }) => plan.sessionKey === W2)?.branch).toEqual([]);
  });
});

// The move's own refusals that still apply (review of step 5, finding 2).
describe("repointPositionReports: what a move would refuse, it leaves and names", () => {
  it("leaves a report the new holder is below, so no loop is made", async () => {
    checks.below.add(`${W1}>${NEW}`);
    const result = await repoint();

    expect(result.notMoved).toEqual([{ sessionKey: W1, label: "notes-w1" }]);
    expect(moves.written.map(({ plan }) => plan.sessionKey)).toEqual([W2]);
  });

  it("leaves a report in another project", async () => {
    checks.projects.set(NEW, "p-1").set(W2, "p-2");
    const result = await repoint();

    expect(result.notMoved).toEqual([{ sessionKey: W2 }]);
  });

  it("moves none under a sandboxed new holder, or one another instance opened", async () => {
    checks.closed = true;
    const result = await repoint();

    expect(result).toEqual({ moved: [], notMoved: [{ sessionKey: W1, label: "notes-w1" }, { sessionKey: W2 }] });
    expect(moves.written).toEqual([]);
  });
});
