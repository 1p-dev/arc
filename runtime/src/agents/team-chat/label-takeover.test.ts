import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { findSessionEntriesByLabel, getSessionEntry, updateSessionStoreKeys } from "../../config/sessions/store.js";
import { movedLabel, SESSION_LABEL_MAX_LENGTH } from "../../sessions/session-label.js";
import type { LineageEntryFields } from "../../sessions/session-lineage-stamp.js";
import { isSessionAncestor } from "../../sessions/session-subtree.js";
import {
  claimLabelFromHolder,
  holderHasEnded,
  type LabelTakeoverDeps,
  type PlannedLabelTakeover,
  planLabelTakeover,
  positionAgentBelow,
} from "./label-takeover.js";

/**
 * Replacing a session in its position (arc lane D): `teammate` start with a
 * label takes it from a holder that has ended below the starter, in two steps:
 * a plan that moves nothing, and a claim, the start's last step, that passes
 * the label in one write under the store's lock. The store is
 * real (a tiny SQLite store seeded per case); the stored links that prove
 * "below" are a map behind the real ancestry rule, and whether a run is live
 * is a switch, so each case says exactly what holds.
 */

const MAIN = "agent:main:main";
const MANAGER = "agent:main:subagent:manager";
const OLD_WORKER = "agent:worker:subagent:a2a-old";
const NEW_WORKER = "agent:worker:subagent:a2a-new";
const SIBLING = "agent:main:subagent:sibling";
const BELOW_OLD = "agent:worker:subagent:a2a-below-old";
const OTHER_ROOT = "agent:main:dashboard:other";
const LABEL = "release-writer";

const links = new Map<string, LineageEntryFields>([
  [MAIN, {}],
  [MANAGER, { spawnedBy: MAIN }],
  [OLD_WORKER, { spawnedBy: MANAGER }],
  [SIBLING, { spawnedBy: MAIN }],
  [BELOW_OLD, { spawnedBy: OLD_WORKER }],
  [OTHER_ROOT, {}],
]);

let tempRoot = "";
let stateDir = "";
let previousStateDir: string | undefined;
let cfg: PlayerOneConfig;
let liveRuns: Set<string>;
/** Whether a session below the holder has a live run. */
let branchLive: boolean;

function seedWorkerStore(rows: Record<string, Partial<SessionEntry>>): void {
  const dir = path.join(stateDir, "agents", "worker", "sessions");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "sessions.json"), JSON.stringify(rows), "utf8");
}

function storePath(): string {
  return path.join(stateDir, "agents", "worker", "sessions", "sessions.json");
}

function labelOf(key: string): string | undefined {
  return getSessionEntry(storePath(), key)?.label;
}

/** A holder its manager stopped: the stored meaning of ended. */
const ENDED: Partial<SessionEntry> = {
  sessionId: "s-old",
  updatedAt: 1,
  label: LABEL,
  status: "killed",
  spawnedBy: MANAGER,
};

beforeEach(() => {
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "label-takeover-"));
  stateDir = path.join(tempRoot, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  cfg = {
    session: { mainKey: "main", store: path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json") },
    agents: { list: [{ id: "main", default: true }, { id: "worker" }] },
  } as PlayerOneConfig;
  liveRuns = new Set();
  branchLive = false;
});

afterEach(() => {
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

function deps(extra: Partial<LabelTakeoverDeps> = {}): Partial<LabelTakeoverDeps> {
  return {
    isBelow: (ancestorKey, sessionKey) => isSessionAncestor({ ancestorKey, sessionKey, read: (key) => links.get(key) }),
    isRunActive: (sessionId) => liveRuns.has(sessionId),
    branchHasLiveRun: () => branchLive,
    ...extra,
  };
}

// Review of lane D, must-fix 1: every normal turn end writes `done`, so an idle
// session that still holds its position is not ended. Only a stop, a failure
// or a timeout ends one.
describe("holderHasEnded: stopped, failed or timed out, and no live run", () => {
  it.each([
    ["an idle session whose last turn finished", { status: "done" }, false, false],
    ["a failed last run", { status: "failed" }, false, true],
    ["a stopped last run", { status: "killed" }, false, true],
    ["a timed-out last run", { status: "timeout" }, false, true],
    ["a run marked running that a stop was recorded on", { status: "running", abortedLastRun: true }, false, true],
    ["a run marked running, never stopped", { status: "running" }, false, false],
    ["a session that never ran", {}, false, false],
    ["a stopped status with a live run", { status: "killed" }, true, false],
    ["a coding-harness session", { status: "done", acp: { state: "idle" } }, false, false],
    // Arc lane F: a halt is recorded beside the status, which stays `done` for
    // a session that was idle when its branch was halted.
    [
      "an idle session its manager's stop halted",
      { status: "done", haltedAt: 1, haltedBy: "agent:main:main" },
      false,
      true,
    ],
    ["a halted session that is running again", { status: "done", haltedAt: 1 }, true, false],
  ])("%s", (_case, entry, runActive, ended) => {
    expect(holderHasEnded({ sessionId: "s", updatedAt: 1, ...entry } as SessionEntry, runActive)).toBe(ended);
  });
});

describe("movedLabel", () => {
  it("keeps the label and adds a short id", () => {
    expect(movedLabel(LABEL, OLD_WORKER, "0123456789abcdef")).toBe("release-writer~01234567");
  });

  it("stays within the label limit, cutting the label rather than the id", () => {
    const moved = movedLabel("x".repeat(SESSION_LABEL_MAX_LENGTH), OLD_WORKER, "0123456789abcdef");
    expect(moved).toHaveLength(SESSION_LABEL_MAX_LENGTH);
    expect(moved.endsWith("~01234567")).toBe(true);
  });
});

// A label is unique only within its agent's store, so a start that gives one a
// session below holds, and names no agent, is for that session's agent: every
// store is read, and only a session below the caller counts.
describe("positionAgentBelow: the agent whose session below the caller holds the label", () => {
  const position = (callerSessionKey: string, reach: "descendants" | "children" = "descendants") =>
    positionAgentBelow({ cfg, label: LABEL, callerSessionKey, reach, deps: deps() });

  it("is the holder's agent, for a caller at any depth above it", () => {
    seedWorkerStore({ [OLD_WORKER]: ENDED });

    expect(position(MANAGER)).toBe("worker");
    expect(position(MAIN)).toBe("worker");
  });

  it("is nothing for a label held only outside the caller's subtree, or with the caller's reach narrowed", () => {
    seedWorkerStore({ [OLD_WORKER]: ENDED });

    expect(position(SIBLING)).toBeUndefined();
    expect(position(OTHER_ROOT)).toBeUndefined();
    expect(position(MANAGER, "children")).toBeUndefined();
  });

  // Review of the follow-up, finding 1: a single shared store reports every row
  // under the default agent, so the agent is read off the session's key.
  it("reads the agent off the holder's key, and is nothing when sessions of two agents below hold it", () => {
    const held = (...sessionKeys: string[]) =>
      positionAgentBelow({
        cfg,
        label: LABEL,
        callerSessionKey: MAIN,
        reach: "descendants",
        deps: { findHoldersAnywhere: () => sessionKeys.map((sessionKey) => ({ sessionKey })), isBelow: () => true },
      });

    expect(held(OLD_WORKER)).toBe("worker");
    expect(held(OLD_WORKER, SIBLING)).toBeUndefined();
  });
});

const plan = (callerSessionKey: string, extra: Partial<LabelTakeoverDeps> = {}, reach = "descendants" as const) =>
  planLabelTakeover({ cfg, label: LABEL, newSessionKey: NEW_WORKER, callerSessionKey, reach, deps: deps(extra) });

/** Write a row straight into the worker store, as `sessions.create` or another writer would. */
async function writeRow(key: string, entry: Partial<SessionEntry>): Promise<void> {
  await updateSessionStoreKeys({
    storePath: storePath(),
    caller: "test",
    sessionKeys: [key],
    mutate: (store) => {
      store[key] = { ...store[key], updatedAt: store[key]?.updatedAt ?? 1, ...entry } as SessionEntry;
    },
  });
}

/** A planned takeover with its new session created under the claiming label, as start does. */
async function plannedAndCreated(): Promise<PlannedLabelTakeover> {
  const planned = await plan(MANAGER);
  expect(planned.kind).toBe("planned");
  const takeover = planned as PlannedLabelTakeover;
  await writeRow(NEW_WORKER, { sessionId: "s-new", label: takeover.claimLabel, spawnedBy: MANAGER });
  return takeover;
}

const claim = (takeover: PlannedLabelTakeover, extra: Partial<LabelTakeoverDeps> = {}) =>
  claimLabelFromHolder({ cfg, plan: takeover, newSessionKey: NEW_WORKER, deps: deps(extra) });

describe("planLabelTakeover: decides before anything is created, and moves nothing", () => {
  it("plans to take the label from a stopped holder below, leaving it in place", async () => {
    seedWorkerStore({ [OLD_WORKER]: ENDED });
    const result = await plan(MANAGER);

    expect(result).toMatchObject({
      kind: "planned",
      holderKey: OLD_WORKER,
      movedTo: "release-writer~s-old",
      endedAs: "stopped",
    });
    expect((result as PlannedLabelTakeover).claimLabel).toMatch(/^release-writer~new-[0-9a-f]{8}$/);
    expect(labelOf(OLD_WORKER)).toBe(LABEL);
  });

  it("from any level above, not only the direct creator", async () => {
    seedWorkerStore({ [OLD_WORKER]: ENDED });
    expect(await plan(MAIN)).toMatchObject({ kind: "planned" });
  });

  // Review of lane D, finding 3: the position stays where it was in the tree,
  // so the holder's manager can still pin and stop its replacement.
  it("the replacement goes under the holder's own manager, whoever starts it", async () => {
    seedWorkerStore({ [OLD_WORKER]: ENDED });
    expect(await plan(MAIN)).toMatchObject({ kind: "planned", parentKey: MANAGER });
    expect(await plan(MANAGER)).toMatchObject({ kind: "planned", parentKey: MANAGER });
  });

  it.each([
    ["halted by its manager, idle", { status: "done" as const, haltedAt: 5, haltedBy: MANAGER }, "halted"],
    ["failed", { status: "failed" as const }, "failed"],
    ["timed out", { status: "timeout" as const }, "timed out"],
  ])("says how the holder ended: %s", async (_case, entry, endedAs) => {
    seedWorkerStore({ [OLD_WORKER]: { ...ENDED, ...entry } });
    expect(await plan(MANAGER)).toMatchObject({ kind: "planned", endedAs });
  });

  it("a stop recorded on a run the gateway never saw end counts as ended", async () => {
    seedWorkerStore({ [OLD_WORKER]: { ...ENDED, status: "running", abortedLastRun: true } });
    expect(await plan(MANAGER)).toMatchObject({ kind: "planned" });
  });

  describe("everything else plans nothing, so the start is refused as before", () => {
    it.each([
      ["a sibling of the starter", SIBLING],
      ["in another tree", OTHER_ROOT],
      ["the starter itself", OLD_WORKER],
      ["the starter's own manager, so a worker never replaces the session above it", BELOW_OLD],
    ])("the holder is %s", async (_case, caller) => {
      seedWorkerStore({ [OLD_WORKER]: ENDED });
      expect(await plan(caller)).toEqual({ kind: "none" });
    });

    it("stamps that claim another tree grant nothing: only the stored links prove a holder below", async () => {
      seedWorkerStore({ [OLD_WORKER]: ENDED });
      const forged = new Map(links).set(OLD_WORKER, { spawnedBy: MANAGER, rootSessionKey: OTHER_ROOT, spawnDepth: 1 });
      const isBelow = (ancestorKey: string, sessionKey: string) =>
        isSessionAncestor({ ancestorKey, sessionKey, read: (key) => forged.get(key) });

      expect(await plan(OTHER_ROOT, { isBelow })).toEqual({ kind: "none" });
    });

    it("a narrowed starter (sandboxed, a remote peer's turn, another instance's chat) takes nothing", async () => {
      seedWorkerStore({ [OLD_WORKER]: ENDED });
      expect(await plan(MANAGER, {}, "children" as never)).toEqual({ kind: "none" });
    });

    it("a free label needs no takeover", async () => {
      seedWorkerStore({});
      expect(await plan(MANAGER)).toEqual({ kind: "none" });
    });
  });

  describe("a holder below that has not ended refuses the start, naming what to do", () => {
    it.each([
      ["an idle holder (its last turn finished)", { ...ENDED, status: "done" as const }],
      ["a holder that never ran", { sessionId: "s-old", updatedAt: 1, label: LABEL }],
    ])("%s keeps its position, and the starter is told to message it", async (_case, entry) => {
      seedWorkerStore({ [OLD_WORKER]: entry });
      const result = await plan(MANAGER);

      expect(result).toMatchObject({ kind: "refused" });
      expect((result as { message: string }).message).toContain("is idle, not stopped");
    });

    it("a stopped holder with a session still running below it keeps its position", async () => {
      seedWorkerStore({ [OLD_WORKER]: ENDED });
      branchLive = true;
      const result = await plan(MANAGER);

      expect(result).toMatchObject({ kind: "refused" });
      expect((result as { message: string }).message).toContain("a session below it is still running");
    });

    it.each([
      ["a live run", { ...ENDED }, true],
      ["a run still marked running", { ...ENDED, status: "running" as const }, false],
    ])("%s", async (_case, entry, live) => {
      seedWorkerStore({ [OLD_WORKER]: entry });
      if (live) {
        liveRuns.add("s-old");
      }
      const result = await plan(MANAGER);

      expect(result).toMatchObject({ kind: "refused" });
      expect((result as { message: string }).message).toContain("stop it first (oc_subagents action=kill)");
    });
  });

  // Review of the take-over's wakes, finding 4: until the halt has written the
  // wakes it removed on the holder's row, the position does not pass.
  it("a holder a halt is still at work on keeps its position, and the starter is told to try again", async () => {
    seedWorkerStore({ [OLD_WORKER]: ENDED });
    const result = await plan(MANAGER, { isBeingHalted: (key) => key === OLD_WORKER });

    expect(result).toMatchObject({ kind: "refused" });
    expect((result as { message: string }).message).toContain("is being halted right now");
  });

  // Review of lane D, finding 8.
  it("a store that cannot be read never reads as a free label: the start fails", async () => {
    seedWorkerStore({ [OLD_WORKER]: ENDED });
    const findHolders = () => {
      throw new Error("database is locked");
    };

    await expect(plan(MANAGER, { findHolders })).rejects.toThrow("database is locked");
  });
});

// Review of lane D, finding 6: the move and the create used separate locks, so
// the label lay free between them for any session in the store to take, and
// the rollback could not give it back. Now the label passes in one write.
describe("claimLabelFromHolder: the label passes in one write under the store's lock", () => {
  it("the holder keeps <label>~<id> and the new session takes the label, together", async () => {
    seedWorkerStore({ [OLD_WORKER]: ENDED });
    const takeover = await plannedAndCreated();

    expect(await claim(takeover)).toEqual({ ok: true, todos: 0, wakes: [] });
    expect(labelOf(OLD_WORKER)).toBe("release-writer~s-old");
    expect(labelOf(NEW_WORKER)).toBe(LABEL);
  });

  it("until the claim the holder keeps the label, so a start refused before it has nothing to give back", async () => {
    seedWorkerStore({ [OLD_WORKER]: ENDED });
    const takeover = await plannedAndCreated();

    expect(labelOf(OLD_WORKER)).toBe(LABEL);
    expect(labelOf(NEW_WORKER)).toBe(takeover.claimLabel);
  });

  it.each([
    [
      "another session holds the label",
      async () => writeRow("agent:worker:subagent:a2a-intruder", { sessionId: "s-in", label: LABEL }),
      "Another session took it",
    ],
    [
      "another session holds the label the holder would keep",
      async () => writeRow("agent:worker:subagent:a2a-intruder", { sessionId: "s-in", label: "release-writer~s-old" }),
      "Another session took it",
    ],
    ["the holder was relabelled", async () => writeRow(OLD_WORKER, { label: "renamed" }), "started again, or changed"],
    [
      "the holder started again",
      async () => writeRow(OLD_WORKER, { status: "running", abortedLastRun: false }),
      "started again",
    ],
    [
      "the new session is not the one created",
      async () => writeRow(NEW_WORKER, { label: "other" }),
      "started again, or changed",
    ],
  ])("refused, moving nothing, when %s since the plan", async (_case, change, words) => {
    seedWorkerStore({ [OLD_WORKER]: ENDED });
    const takeover = await plannedAndCreated();
    const holderBefore = labelOf(OLD_WORKER);
    await change();
    const holderLabel = labelOf(OLD_WORKER);
    const result = await claim(takeover);

    expect(result).toMatchObject({ ok: false });
    expect((result as { message: string }).message).toContain(words);
    expect(holderBefore).toBe(LABEL);
    expect(labelOf(OLD_WORKER)).toBe(holderLabel);
    expect(labelOf(NEW_WORKER)).not.toBe(LABEL);
  });

  it("refused, moving nothing, when a halt reaches the holder between the plan and the claim", async () => {
    seedWorkerStore({ [OLD_WORKER]: { ...ENDED, todos: { revision: 1, updatedAt: 1, items: [] } } });
    const takeover = await plannedAndCreated();
    const result = await claim(takeover, { isBeingHalted: (key) => key === OLD_WORKER });

    expect((result as { message: string }).message).toContain("is being halted right now");
    expect(labelOf(OLD_WORKER)).toBe(LABEL);
  });

  it("refused, moving nothing, when the holder's run is live again at the claim", async () => {
    seedWorkerStore({ [OLD_WORKER]: ENDED });
    const takeover = await plannedAndCreated();
    liveRuns.add("s-old");

    expect(await claim(takeover)).toMatchObject({ ok: false });
    expect(labelOf(OLD_WORKER)).toBe(LABEL);
  });

  it("refused, moving nothing, when a session below the holder runs again at the claim", async () => {
    seedWorkerStore({ [OLD_WORKER]: ENDED });
    const takeover = await plannedAndCreated();
    branchLive = true;

    const result = await claim(takeover);
    expect((result as { message: string }).message).toContain("a session below it is still running");
    expect(labelOf(OLD_WORKER)).toBe(LABEL);
  });

  // Review of lane D, finding 8: a read that fails is not a free label.
  it("a store read that fails inside the claim refuses, moving nothing, and names no path or raw error", async () => {
    seedWorkerStore({ [OLD_WORKER]: ENDED });
    const takeover = await plannedAndCreated();
    const findHolders = () => {
      throw new Error("SQLITE_IOERR at /data/state/sessions.db");
    };
    const result = await claim(takeover, { findHolders });

    expect(result).toEqual({
      ok: false,
      message:
        "The label release-writer could not be passed on: the session store could not be read. Nothing was replaced; try again.",
    });
    expect(labelOf(OLD_WORKER)).toBe(LABEL);
    expect(labelOf(NEW_WORKER)).toBe(takeover.claimLabel);
  });

  // Frank, 2026-11-17: what waits on a position is on its holder's todo list,
  // so its open items move with the label, in the same write.
  describe("the holder's open todo items move with the label", () => {
    const TODOS = {
      revision: 3,
      updatedAt: 1,
      items: [
        { id: "t1", text: "Ask the operator about the logo", status: "pending" },
        { id: "t2", text: "Draft the plan", status: "completed" },
        { id: "t3", text: "Review the worker's result", status: "in_progress" },
      ],
    } as SessionEntry["todos"];
    const todosOf = (key: string) => getSessionEntry(storePath(), key)?.todos;

    it("pending and in-progress items go to the new session; the finished ones stay", async () => {
      seedWorkerStore({ [OLD_WORKER]: { ...ENDED, todos: TODOS } });
      const takeover = await plannedAndCreated();

      expect(await claim(takeover, { now: () => 50 })).toEqual({ ok: true, todos: 2, wakes: [] });
      expect(todosOf(NEW_WORKER)).toEqual({
        revision: 1,
        updatedAt: 50,
        items: [
          { id: "t1", text: "Ask the operator about the logo", status: "pending" },
          { id: "t3", text: "Review the worker's result", status: "in_progress" },
        ],
      });
      expect(todosOf(OLD_WORKER)).toEqual({
        revision: 4,
        updatedAt: 50,
        items: [{ id: "t2", text: "Draft the plan", status: "completed" }],
      });
    });

    it("a refused claim moves none", async () => {
      seedWorkerStore({ [OLD_WORKER]: { ...ENDED, todos: TODOS } });
      const takeover = await plannedAndCreated();
      liveRuns.add("s-old");

      expect(await claim(takeover)).toMatchObject({ ok: false });
      expect(todosOf(OLD_WORKER)).toEqual(TODOS);
      expect(todosOf(NEW_WORKER)).toBeUndefined();
    });

    // Hostile: two starts racing for one label move everything once.
    it("two starts racing for one label: one takes the position and the items, the other takes nothing", async () => {
      seedWorkerStore({ [OLD_WORKER]: { ...ENDED, todos: TODOS } });
      const first = await plannedAndCreated();
      const SECOND = "agent:worker:subagent:a2a-second";
      const second = (await planLabelTakeover({
        cfg,
        label: LABEL,
        newSessionKey: SECOND,
        callerSessionKey: MANAGER,
        reach: "descendants",
        deps: deps(),
      })) as PlannedLabelTakeover;
      await writeRow(SECOND, { sessionId: "s-second", label: second.claimLabel, spawnedBy: MANAGER });

      const results = await Promise.all([
        claim(first),
        claimLabelFromHolder({ cfg, plan: second, newSessionKey: SECOND, deps: deps() }),
      ]);

      expect(results.filter((result) => result.ok)).toEqual([{ ok: true, todos: 2, wakes: [] }]);
      const winner = results[0]?.ok ? NEW_WORKER : SECOND;
      const loser = winner === NEW_WORKER ? SECOND : NEW_WORKER;
      expect(labelOf(winner)).toBe(LABEL);
      expect(todosOf(winner)?.items.map((item) => item.id)).toEqual(["t1", "t3"]);
      expect(todosOf(loser)).toBeUndefined();
      expect(todosOf(OLD_WORKER)?.items.map((item) => item.id)).toEqual(["t2"]);
    });
  });

  // Frank, 2026-11-17: a halt keeps the wakes it removed on the row; the
  // claim takes them off it, so they are set again for one new session only.
  it("takes the wakes the holder's halt removed off its row, for the new session, once", async () => {
    const wake = {
      dueAtMs: 99,
      job: {
        name: "Timer: the deadline",
        enabled: true,
        schedule: { kind: "at" as const, at: "2026-11-17T10:00:00.000Z" },
        sessionTarget: `session:${OLD_WORKER}` as const,
        wakeMode: "now" as const,
        payload: { kind: "sessionInput" as const, systemMessage: "Report.", uiMessage: "Report", maxRuns: 1 },
      },
    };
    seedWorkerStore({ [OLD_WORKER]: { ...ENDED, haltedAt: 5, haltedBy: MANAGER, haltedWakes: [wake] } });
    const takeover = await plannedAndCreated();

    expect(await claim(takeover)).toEqual({ ok: true, todos: 0, wakes: [wake] });
    expect(getSessionEntry(storePath(), OLD_WORKER)?.haltedWakes).toBeUndefined();
    expect(getSessionEntry(storePath(), OLD_WORKER)?.haltedAt).toBe(5);
    expect(await claim(takeover)).toMatchObject({ ok: false });
  });

  it("only labels are written: the label lookup still finds exactly the new session", async () => {
    seedWorkerStore({ [OLD_WORKER]: ENDED });
    const takeover = await plannedAndCreated();
    await claim(takeover);

    expect(
      findSessionEntriesByLabel([{ agentId: "worker", storePath: storePath() }], LABEL).map((row) => row.sessionKey),
    ).toEqual([NEW_WORKER]);
  });
});
