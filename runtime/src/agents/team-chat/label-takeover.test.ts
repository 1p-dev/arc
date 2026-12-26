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
import { claimLabelFromHolder } from "./label-claim.js";
import { holderHasEnded } from "./label-holder.js";
import {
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
/** Sessions with a turn waiting in a lane to start (the `queued` state). */
let queuedRuns: Set<string>;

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
  queuedRuns = new Set();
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
    isRunQueued: ({ sessionKey }) => queuedRuns.has(sessionKey),
    // The start opens it for a holder in the caller's project and sight (runtime-thread.ts).
    mayReachOutside: () => true,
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

  describe("a holder that is not below the starter takes nothing over", () => {
    it("the starter itself plans nothing, so the start is refused as before", async () => {
      seedWorkerStore({ [OLD_WORKER]: ENDED });
      expect(await plan(OLD_WORKER)).toEqual({ kind: "none" });
    });

    // Hostile: a worker replacing its own manager takes nothing, with no loop.
    it("the starter's own manager is refused, named: a worker never takes the label of a session above it", async () => {
      seedWorkerStore({ [OLD_WORKER]: ENDED });
      expect(await plan(BELOW_OLD)).toEqual({
        kind: "refused",
        holderKey: OLD_WORKER,
        message: expect.stringContaining(`${OLD_WORKER}, a session above you, holds it`),
      });
    });

    // Protocol test 5b: an ended session of an earlier chat held the label.
    it.each([
      ["a sibling of the starter", SIBLING],
      ["in another tree", OTHER_ROOT],
    ])(
      "an ended holder %s only gives its label up: a release, under the starter, taking no position",
      async (_case, caller) => {
        seedWorkerStore({ [OLD_WORKER]: ENDED });
        const result = await plan(caller, { now: () => Date.UTC(2026, 10, 17) });

        expect(result).toMatchObject({
          kind: "planned",
          mode: "release",
          holderKey: OLD_WORKER,
          parentKey: caller,
          position: {},
          movedTo: "release-writer (ended 1970-01-01 ~s-old)",
        });
      },
    );

    // Review of the release, must-fix: another project's session, or one the
    // caller's session visibility hides, is neither renamed nor named.
    it("a holder the caller may not reach plans nothing, naming nobody", async () => {
      seedWorkerStore({ [OLD_WORKER]: ENDED });
      expect(await plan(SIBLING, { mayReachOutside: () => false })).toEqual({ kind: "none" });
      // Closed by default: only the start opens it.
      const { mayReachOutside: _open, ...closed } = deps();
      expect(
        await planLabelTakeover({
          cfg,
          label: LABEL,
          newSessionKey: NEW_WORKER,
          callerSessionKey: SIBLING,
          reach: "descendants",
          deps: closed,
        }),
      ).toEqual({ kind: "none" });
    });

    it("names the day the holder ended in the label it keeps", async () => {
      seedWorkerStore({ [OLD_WORKER]: { ...ENDED, endedAt: Date.UTC(2026, 10, 3, 12) } });
      expect(await plan(SIBLING)).toMatchObject({ movedTo: "release-writer (ended 2026-11-03 ~s-old)" });
    });

    it.each([
      ["idle", { ...ENDED, status: "done" as const }],
      ["running", { ...ENDED, status: "running" as const }],
      ["a coding harness", { ...ENDED, acp: { backend: "claude" } as never }],
    ])("a %s holder outside the tree keeps the label, and the refusal names it", async (_case, entry) => {
      seedWorkerStore({ [OLD_WORKER]: entry });
      expect(await plan(SIBLING)).toEqual({
        kind: "refused",
        holderKey: OLD_WORKER,
        message: expect.stringContaining(`${OLD_WORKER} holds it, outside your tree, and has not ended`),
      });
    });

    it("stamps that claim another tree grant nothing: only the stored links prove a holder below", async () => {
      seedWorkerStore({ [OLD_WORKER]: ENDED });
      const forged = new Map(links).set(OLD_WORKER, { spawnedBy: MANAGER, rootSessionKey: OTHER_ROOT, spawnDepth: 1 });
      const isBelow = (ancestorKey: string, sessionKey: string) =>
        isSessionAncestor({ ancestorKey, sessionKey, read: (key) => forged.get(key) });

      expect(await plan(OTHER_ROOT, { isBelow })).toMatchObject({ kind: "planned", mode: "release", position: {} });
    });

    it("a narrowed starter (sandboxed, a remote peer's turn, another instance's chat) takes nothing", async () => {
      seedWorkerStore({ [OLD_WORKER]: ENDED });
      expect(await plan(MANAGER, {}, "children" as never)).toEqual({ kind: "none" });
      expect(await plan(SIBLING, {}, "children" as never)).toEqual({ kind: "none" });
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

  // The queue lane's `queued` state (d986138fba): a turn waiting in a lane
  // starts as soon as the lane frees, so its session has not ended.
  it("a stopped holder with a turn queued to start keeps its position", async () => {
    seedWorkerStore({ [OLD_WORKER]: ENDED });
    queuedRuns.add(OLD_WORKER);
    const result = await plan(MANAGER);

    expect(result).toMatchObject({ kind: "refused", holderKey: OLD_WORKER });
    expect((result as { message: string }).message).toContain("still running");
  });

  it("a stopped holder outside the tree with a turn queued keeps its label", async () => {
    seedWorkerStore({ [OLD_WORKER]: ENDED });
    queuedRuns.add(OLD_WORKER);

    expect(await plan(SIBLING)).toMatchObject({ kind: "refused", holderKey: OLD_WORKER });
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

    expect(await claim(takeover)).toEqual({ ok: true, todos: 0, wakes: [], inputs: [] });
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

  it("refused, moving nothing, when a turn of the holder is queued again at the claim", async () => {
    seedWorkerStore({ [OLD_WORKER]: ENDED });
    const takeover = await plannedAndCreated();
    queuedRuns.add(OLD_WORKER);

    expect(await claim(takeover)).toMatchObject({ ok: false });
    expect(labelOf(OLD_WORKER)).toBe(LABEL);
  });

  // Protocol test 5b: an ended session outside the tree gives its label up, and nothing else.
  it("a release passes only the label: the holder keeps its todo items, its divisions and its wakes", async () => {
    const wake = { job: { name: "Timer: x" } } as never;
    seedWorkerStore({
      [OLD_WORKER]: {
        ...ENDED,
        arcTeamsLed: ["div-old"],
        haltedWakes: [wake],
        todos: { revision: 1, updatedAt: 1, items: [{ id: "t1", text: "Open", status: "pending" }] },
      },
    });
    const release = (await planLabelTakeover({
      cfg,
      label: LABEL,
      newSessionKey: NEW_WORKER,
      callerSessionKey: SIBLING,
      reach: "descendants",
      deps: deps(),
    })) as PlannedLabelTakeover;
    expect(release).toMatchObject({ kind: "planned", mode: "release" });
    await writeRow(NEW_WORKER, { sessionId: "s-new", label: release.claimLabel, spawnedBy: SIBLING });

    expect(await claim(release)).toEqual({ ok: true, todos: 0, wakes: [], inputs: [] });
    expect(labelOf(NEW_WORKER)).toBe(LABEL);
    expect(getSessionEntry(storePath(), OLD_WORKER)).toMatchObject({
      label: release.movedTo,
      arcTeamsLed: ["div-old"],
      haltedWakes: [wake],
      todos: { items: [{ id: "t1", status: "pending" }] },
    });
    expect(getSessionEntry(storePath(), NEW_WORKER)?.todos).toBeUndefined();
  });

  it("refused, moving nothing, when the holder's run is live again at the claim", async () => {
    seedWorkerStore({ [OLD_WORKER]: ENDED });
    const takeover = await plannedAndCreated();
    liveRuns.add("s-old");

    expect(await claim(takeover)).toMatchObject({ ok: false });
    expect(labelOf(OLD_WORKER)).toBe(LABEL);
  });

  // Frank, 2026-11-17: a holder that died with workers still running can be
  // replaced; they come under the new holder (position-reports.ts).
  it("passes the position of a stopped holder whose worker below is still running", async () => {
    seedWorkerStore({
      [OLD_WORKER]: ENDED,
      [BELOW_OLD]: { sessionId: "s-below", updatedAt: 1, status: "running", spawnedBy: OLD_WORKER },
    });
    liveRuns.add("s-below");
    const takeover = await plannedAndCreated();

    expect(await claim(takeover)).toMatchObject({ ok: true });
    expect(labelOf(NEW_WORKER)).toBe(LABEL);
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

      expect(await claim(takeover, { now: () => 50 })).toEqual({ ok: true, todos: 2, wakes: [], inputs: [] });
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

    it("named lists pass on list by list, with the hidden mark, beside the unnamed one", async () => {
      const list = (name: string, hidden: boolean, items: NonNullable<SessionEntry["todos"]>["items"]) => ({
        name,
        hidden,
        revision: 2,
        updatedAt: 1,
        items,
      });
      const open = { id: "n1", text: "Wait for the printer", status: "pending" as const };
      const done = { id: "n2", text: "Choose the paper", status: "completed" as const };
      seedWorkerStore({
        [OLD_WORKER]: {
          ...ENDED,
          todos: TODOS,
          todoLists: [list("Leaflet", false, [open, done]), list("Own", true, [{ ...open, id: "n3" }])],
        },
      });
      const takeover = await plannedAndCreated();

      expect(await claim(takeover, { now: () => 50 })).toEqual({ ok: true, todos: 4, wakes: [], inputs: [] });
      expect(getSessionEntry(storePath(), NEW_WORKER)?.todoLists).toEqual([
        { name: "Leaflet", hidden: false, revision: 1, updatedAt: 50, items: [open] },
        { name: "Own", hidden: true, revision: 1, updatedAt: 50, items: [{ ...open, id: "n3" }] },
      ]);
      expect(getSessionEntry(storePath(), OLD_WORKER)?.todoLists).toEqual([
        { name: "Leaflet", hidden: false, revision: 3, updatedAt: 50, items: [done] },
        { name: "Own", hidden: true, revision: 3, updatedAt: 50, items: [] },
      ]);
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

      expect(results.filter((result) => result.ok)).toEqual([{ ok: true, todos: 2, wakes: [], inputs: [] }]);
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

    expect(await claim(takeover)).toEqual({ ok: true, todos: 0, wakes: [wake], inputs: [] });
    expect(getSessionEntry(storePath(), OLD_WORKER)?.haltedWakes).toBeUndefined();
    expect(getSessionEntry(storePath(), OLD_WORKER)?.haltedAt).toBe(5);
    expect(await claim(takeover)).toMatchObject({ ok: false });
  });

  // Skills run A, 2026-11-17: a halt keeps the messages it dropped on the row,
  // and the claim takes them off it, so they reach one new session only.
  it("takes the messages the holder's halt dropped off its row, for the new session, once", async () => {
    const dropped = [
      {
        idempotencyKey: "k1",
        queuedAt: 3,
        from: "operator",
        preview: "Make it a checklist.",
        input: { text: "Make it a checklist." },
      },
      { idempotencyKey: "k2", queuedAt: 4, from: "agent:main:subagent:manager", preview: "Plain prose." },
    ];
    seedWorkerStore({ [OLD_WORKER]: { ...ENDED, haltedAt: 5, haltedBy: MANAGER, haltedInputs: dropped } });
    const takeover = await plannedAndCreated();

    expect(await claim(takeover)).toEqual({ ok: true, todos: 0, wakes: [], inputs: dropped });
    expect(getSessionEntry(storePath(), OLD_WORKER)?.haltedInputs).toBeUndefined();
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

// Frank, 2026-11-17: the position is the label, and a manager may put someone
// else in it. A replacement of another agent takes the position over across
// the two agents' stores, and makes no second session with the label.
describe("a replacement of another agent takes the position over across the stores", () => {
  const WRITER_NEW = "agent:writer:subagent:a2a-writer";
  const writerStorePath = () => path.join(stateDir, "agents", "writer", "sessions", "sessions.json");
  const rowIn = (store: string, key: string) => getSessionEntry(store, key);
  const TODOS = {
    revision: 2,
    updatedAt: 1,
    items: [
      { id: "t1", text: "Ask the operator about the logo", status: "pending" },
      { id: "t2", text: "Draft the plan", status: "completed" },
    ],
  } as SessionEntry["todos"];

  function seedWriterStore(rows: Record<string, Partial<SessionEntry>>): void {
    fs.mkdirSync(path.dirname(writerStorePath()), { recursive: true });
    fs.writeFileSync(writerStorePath(), JSON.stringify(rows), "utf8");
  }

  async function writeWriterRow(key: string, entry: Partial<SessionEntry>): Promise<void> {
    await updateSessionStoreKeys({
      storePath: writerStorePath(),
      caller: "test",
      sessionKeys: [key],
      mutate: (store) => {
        store[key] = { ...store[key], updatedAt: store[key]?.updatedAt ?? 1, ...entry } as SessionEntry;
      },
    });
  }

  beforeEach(() => {
    cfg = { ...cfg, agents: { list: [{ id: "main", default: true }, { id: "worker" }, { id: "writer" }] } };
  });

  const planFor = (newSessionKey: string, callerSessionKey = MANAGER, extra: Partial<LabelTakeoverDeps> = {}) =>
    planLabelTakeover({ cfg, label: LABEL, newSessionKey, callerSessionKey, reach: "descendants", deps: deps(extra) });

  async function crossPlannedAndCreated(newSessionKey = WRITER_NEW): Promise<PlannedLabelTakeover> {
    const planned = await planFor(newSessionKey);
    expect(planned).toMatchObject({ kind: "planned", holderKey: OLD_WORKER, parentKey: MANAGER });
    const takeover = planned as PlannedLabelTakeover;
    await writeWriterRow(newSessionKey, {
      sessionId: `s-${newSessionKey}`,
      label: takeover.claimLabel,
      spawnedBy: MANAGER,
    });
    return takeover;
  }

  it("plans to take the position from the holder below in the other agent's store", async () => {
    seedWorkerStore({ [OLD_WORKER]: ENDED });
    seedWriterStore({});

    expect(await planFor(WRITER_NEW)).toMatchObject({ kind: "planned", holderKey: OLD_WORKER, agentId: "writer" });
  });

  it.each([
    ["the holder is in another manager's tree", SIBLING],
    ["the caller is the holder's own worker", BELOW_OLD],
  ])("plans nothing when %s", async (_case, caller) => {
    seedWorkerStore({ [OLD_WORKER]: ENDED });
    seedWriterStore({});

    expect(await planFor(WRITER_NEW, caller)).toEqual({ kind: "none" });
  });

  it("is refused, naming the holder, when a live session of the new agent outside the tree holds the label", async () => {
    seedWorkerStore({});
    seedWriterStore({ "agent:writer:subagent:a2a-elsewhere": { sessionId: "s-else", updatedAt: 1, label: LABEL } });

    expect(await planFor(WRITER_NEW)).toMatchObject({
      kind: "refused",
      holderKey: "agent:writer:subagent:a2a-elsewhere",
    });
  });

  it("passes the label, the open todo items and the halt's wakes across, leaving the holder its history", async () => {
    const wake = {
      job: {
        name: "Timer: the deadline",
        enabled: true,
        schedule: { kind: "at" as const, at: "2026-12-01T09:00:00.000Z" },
        sessionTarget: `session:${OLD_WORKER}` as const,
        wakeMode: "now" as const,
        payload: { kind: "sessionInput" as const, systemMessage: "Report.", uiMessage: "Report", maxRuns: 1 },
      },
    };
    const dropped = [
      {
        idempotencyKey: "k1",
        queuedAt: 3,
        from: "operator",
        preview: "Add a section.",
        input: { text: "Add a section." },
      },
    ];
    seedWorkerStore({
      [OLD_WORKER]: {
        ...ENDED,
        haltedAt: 5,
        haltedBy: MANAGER,
        todos: TODOS,
        haltedWakes: [wake],
        haltedInputs: dropped,
      },
    });
    seedWriterStore({});
    const takeover = await crossPlannedAndCreated();

    expect(
      await claimLabelFromHolder({ cfg, plan: takeover, newSessionKey: WRITER_NEW, deps: deps({ now: () => 50 }) }),
    ).toEqual({ ok: true, todos: 1, wakes: [wake], inputs: dropped });
    expect(rowIn(writerStorePath(), WRITER_NEW)).toMatchObject({
      label: LABEL,
      todos: { items: [{ id: "t1", status: "pending" }] },
    });
    const old = rowIn(storePath(), OLD_WORKER);
    expect(old).toMatchObject({ label: "release-writer~s-old", todos: { items: [{ id: "t2" }] } });
    expect(old?.haltedWakes).toBeUndefined();
    expect(old?.haltedInputs).toBeUndefined();
  });

  it("is refused, moving nothing, when another session of the new agent took the label meanwhile", async () => {
    seedWorkerStore({ [OLD_WORKER]: { ...ENDED, todos: TODOS } });
    seedWriterStore({});
    const takeover = await crossPlannedAndCreated();
    await writeWriterRow("agent:writer:subagent:a2a-intruder", { sessionId: "s-in", label: LABEL });

    const result = await claimLabelFromHolder({ cfg, plan: takeover, newSessionKey: WRITER_NEW, deps: deps() });

    expect(result).toMatchObject({ ok: false, message: expect.stringContaining("Another session took it") });
    expect(rowIn(storePath(), OLD_WORKER)).toMatchObject({ label: LABEL, todos: TODOS });
    expect(rowIn(writerStorePath(), WRITER_NEW)?.label).toBe(takeover.claimLabel);
  });

  // Hostile: two starts racing for one label move everything once.
  it("two replacements of the new agent racing for the label: one takes it all, the other nothing", async () => {
    seedWorkerStore({ [OLD_WORKER]: { ...ENDED, todos: TODOS } });
    seedWriterStore({});
    const SECOND = "agent:writer:subagent:a2a-second";
    const first = await crossPlannedAndCreated();
    const second = await crossPlannedAndCreated(SECOND);

    const results = await Promise.all([
      claimLabelFromHolder({ cfg, plan: first, newSessionKey: WRITER_NEW, deps: deps() }),
      claimLabelFromHolder({ cfg, plan: second, newSessionKey: SECOND, deps: deps() }),
    ]);

    expect(results.filter((result) => result.ok)).toHaveLength(1);
    const labels = [rowIn(writerStorePath(), WRITER_NEW)?.label, rowIn(writerStorePath(), SECOND)?.label];
    expect(labels.filter((label) => label === LABEL)).toHaveLength(1);
    const todos = [rowIn(writerStorePath(), WRITER_NEW)?.todos, rowIn(writerStorePath(), SECOND)?.todos];
    expect(todos.filter(Boolean)).toHaveLength(1);
  });

  it("leaves the holder holding everything when its write fails after the new row was written", async () => {
    seedWorkerStore({ [OLD_WORKER]: { ...ENDED, todos: TODOS } });
    seedWriterStore({});
    const takeover = await crossPlannedAndCreated();
    const updateKeys: LabelTakeoverDeps["updateKeys"] = async (params) =>
      params.storePath === storePath()
        ? await updateSessionStoreKeys({
            ...params,
            mutate: async (store) => {
              await params.mutate(store);
              throw new Error("disk full");
            },
          })
        : await updateSessionStoreKeys(params);

    const result = await claimLabelFromHolder({
      cfg,
      plan: takeover,
      newSessionKey: WRITER_NEW,
      deps: deps({ updateKeys }),
    });

    expect(result).toMatchObject({ ok: false, message: expect.stringContaining("could not be passed on") });
    // The new row was written first; the start's rollback removes it, and the holder never lost anything.
    expect(rowIn(writerStorePath(), WRITER_NEW)?.label).toBe(LABEL);
    expect(rowIn(storePath(), OLD_WORKER)).toMatchObject({ label: LABEL, todos: TODOS });
  });

  it("is refused when the holder's run starts again while the claim waits for the new store", async () => {
    seedWorkerStore({ [OLD_WORKER]: ENDED });
    seedWriterStore({});
    const takeover = await crossPlannedAndCreated();
    let reads = 0;
    // Ended at the first look, under the holder's lock; running by the second, under the new store's.
    const isRunActive = () => (reads += 1) > 1;

    const result = await claimLabelFromHolder({
      cfg,
      plan: takeover,
      newSessionKey: WRITER_NEW,
      deps: deps({ isRunActive }),
    });

    expect(result).toMatchObject({ ok: false, message: expect.stringContaining("started again") });
    expect(labelOf(OLD_WORKER)).toBe(LABEL);
    expect(rowIn(writerStorePath(), WRITER_NEW)?.label).toBe(takeover.claimLabel);
  });

  it("two claims across the same two stores in opposite directions both finish", async () => {
    const WRITER_OLD = "agent:writer:subagent:a2a-writer-old";
    const WORKER_NEW = "agent:worker:subagent:a2a-worker-new";
    const OTHER = "editor";
    seedWorkerStore({ [OLD_WORKER]: ENDED });
    seedWriterStore({ [WRITER_OLD]: { ...ENDED, sessionId: "s-writer-old", label: OTHER } });
    const everywhere = deps({ isBelow: () => true });
    const toWriter = (await planFor(WRITER_NEW, MANAGER, { isBelow: () => true })) as PlannedLabelTakeover;
    const toWorker = (await planLabelTakeover({
      cfg,
      label: OTHER,
      newSessionKey: WORKER_NEW,
      callerSessionKey: MANAGER,
      reach: "descendants",
      deps: everywhere,
    })) as PlannedLabelTakeover;
    expect([toWriter.holderKey, toWorker.holderKey]).toEqual([OLD_WORKER, WRITER_OLD]);
    await writeWriterRow(WRITER_NEW, { sessionId: "s-wn", label: toWriter.claimLabel, spawnedBy: MANAGER });
    await writeRow(WORKER_NEW, { sessionId: "s-kn", label: toWorker.claimLabel, spawnedBy: MANAGER });

    const results = await Promise.all([
      claimLabelFromHolder({ cfg, plan: toWriter, newSessionKey: WRITER_NEW, deps: everywhere }),
      claimLabelFromHolder({ cfg, plan: toWorker, newSessionKey: WORKER_NEW, deps: everywhere }),
    ]);

    expect(results.map((result) => result.ok)).toEqual([true, true]);
    expect(rowIn(writerStorePath(), WRITER_NEW)?.label).toBe(LABEL);
    expect(labelOf(WORKER_NEW)).toBe(OTHER);
  });

  it("passes the divisions the position led across with it, and only to a new session that leads them", async () => {
    seedWorkerStore({ [OLD_WORKER]: { ...ENDED, arcTeamsLed: ["div-notes"] } });
    seedWriterStore({});
    const takeover = await crossPlannedAndCreated();

    expect(await claimLabelFromHolder({ cfg, plan: takeover, newSessionKey: WRITER_NEW, deps: deps() })).toMatchObject({
      ok: false,
    });
    await writeWriterRow(WRITER_NEW, { arcTeamsLed: ["div-notes"] });
    expect(await claimLabelFromHolder({ cfg, plan: takeover, newSessionKey: WRITER_NEW, deps: deps() })).toMatchObject({
      ok: true,
    });
    expect(rowIn(storePath(), OLD_WORKER)?.arcTeamsLed).toBeUndefined();
  });

  it("refuses, naming what to do, when the holder in the other store is idle, not stopped", async () => {
    seedWorkerStore({ [OLD_WORKER]: { ...ENDED, status: "done" } });
    seedWriterStore({});
    const result = await planFor(WRITER_NEW);

    expect(result).toMatchObject({ kind: "refused", message: expect.stringContaining("is idle, not stopped") });
  });

  it("takes the holder below when a third store holds the label outside the caller's tree", async () => {
    seedWorkerStore({ [OLD_WORKER]: ENDED });
    seedWriterStore({});
    const mainStore = path.join(stateDir, "agents", "main", "sessions", "sessions.json");
    fs.mkdirSync(path.dirname(mainStore), { recursive: true });
    fs.writeFileSync(mainStore, JSON.stringify({ [OTHER_ROOT]: { sessionId: "s-other", updatedAt: 1, label: LABEL } }));

    expect(await planFor(WRITER_NEW)).toMatchObject({ kind: "planned", holderKey: OLD_WORKER });
  });

  // Review of the release, finding 4: releasing the one outside the tree would
  // leave the label held twice, once below the caller.
  it("refuses, naming the position below, when the label is also held below the caller in another store", async () => {
    seedWorkerStore({ [OLD_WORKER]: ENDED });
    seedWriterStore({ "agent:writer:subagent:a2a-elsewhere": { ...ENDED, sessionId: "s-else" } });

    expect(await planFor(WRITER_NEW)).toMatchObject({
      kind: "refused",
      holderKey: OLD_WORKER,
      message: expect.stringContaining("start worker to take that position over"),
    });
  });
});
