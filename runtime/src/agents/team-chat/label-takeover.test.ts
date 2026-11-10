import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { findSessionEntriesByLabel, getSessionEntry } from "../../config/sessions/store.js";
import { SESSION_LABEL_MAX_LENGTH } from "../../sessions/session-label.js";
import type { LineageEntryFields } from "../../sessions/session-lineage-stamp.js";
import { isSessionAncestor } from "../../sessions/session-subtree.js";
import { holderHasEnded, movedLabel, takeOverEndedLabel, type LabelTakeoverDeps } from "./label-takeover.js";

/**
 * Replacing a session in its position (arc lane D): `teammate` start with a
 * label takes it from a holder that has ended below the starter. The store is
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
const ENDED: Partial<SessionEntry> = { sessionId: "s-old", updatedAt: 1, label: LABEL, status: "killed" };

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

const takeOver = (callerSessionKey: string, extra: Partial<LabelTakeoverDeps> = {}, reach = "descendants" as const) =>
  takeOverEndedLabel({ cfg, label: LABEL, newSessionKey: NEW_WORKER, callerSessionKey, reach, deps: deps(extra) });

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

describe("takeOverEndedLabel on a real store", () => {
  it("moves an ended holder below the starter aside, and the label is free for the new session", async () => {
    seedWorkerStore({ [OLD_WORKER]: ENDED });
    const result = await takeOver(MANAGER);

    expect(result).toMatchObject({ kind: "taken", holderKey: OLD_WORKER, movedTo: "release-writer~s-old" });
    expect(labelOf(OLD_WORKER)).toBe("release-writer~s-old");
    expect(findSessionEntriesByLabel([{ agentId: "worker", storePath: storePath() }], LABEL)).toEqual([]);
  });

  it("from any level above, not only the direct creator", async () => {
    seedWorkerStore({ [OLD_WORKER]: ENDED });
    expect(await takeOver(MAIN)).toMatchObject({ kind: "taken" });
  });

  it("a stopped run the gateway never saw end counts as ended", async () => {
    seedWorkerStore({ [OLD_WORKER]: { ...ENDED, status: "running", abortedLastRun: true } });
    expect(await takeOver(MANAGER)).toMatchObject({ kind: "taken" });
  });

  it("restore gives the label back when the start fails", async () => {
    seedWorkerStore({ [OLD_WORKER]: ENDED });
    const result = await takeOver(MANAGER);
    expect(result.kind).toBe("taken");
    await (result as { restore: () => Promise<void> }).restore();

    expect(labelOf(OLD_WORKER)).toBe(LABEL);
  });

  it("restore leaves the label alone if another session holds it by then", async () => {
    seedWorkerStore({ [OLD_WORKER]: ENDED });
    const result = await takeOver(MANAGER, { isLabelTaken: (_path, label) => label === LABEL });
    // The moved label is free (the stub says only LABEL is held), so the move went through.
    expect(result.kind).toBe("taken");
    await (result as { restore: () => Promise<void> }).restore();

    expect(labelOf(OLD_WORKER)).toBe("release-writer~s-old");
  });

  describe("everything else is left as it was, so the start is refused as before", () => {
    it.each([
      ["a sibling of the starter", SIBLING],
      ["in another tree", OTHER_ROOT],
      ["the starter itself", OLD_WORKER],
      ["the starter's own creator", BELOW_OLD],
    ])("the holder is %s: nothing moves", async (_case, caller) => {
      seedWorkerStore({ [OLD_WORKER]: ENDED });
      expect(await takeOver(caller)).toEqual({ kind: "none" });
      expect(labelOf(OLD_WORKER)).toBe(LABEL);
    });

    it("stamps that claim another tree grant nothing: only the stored links prove a holder below", async () => {
      seedWorkerStore({ [OLD_WORKER]: ENDED });
      const forged = new Map(links).set(OLD_WORKER, { spawnedBy: MANAGER, rootSessionKey: OTHER_ROOT, spawnDepth: 1 });
      const isBelow = (ancestorKey: string, sessionKey: string) =>
        isSessionAncestor({ ancestorKey, sessionKey, read: (key) => forged.get(key) });

      expect(await takeOver(OTHER_ROOT, { isBelow })).toEqual({ kind: "none" });
      expect(labelOf(OLD_WORKER)).toBe(LABEL);
    });

    it("a narrowed starter (sandboxed, a remote peer's turn, another instance's chat) takes nothing", async () => {
      seedWorkerStore({ [OLD_WORKER]: ENDED });
      expect(await takeOver(MANAGER, {}, "children" as never)).toEqual({ kind: "none" });
      expect(labelOf(OLD_WORKER)).toBe(LABEL);
    });

    it("a free label needs no takeover", async () => {
      seedWorkerStore({});
      expect(await takeOver(MANAGER)).toEqual({ kind: "none" });
    });
  });

  describe("a holder below that has not ended refuses the start, naming what to do", () => {
    it.each([
      ["an idle holder (its last turn finished)", { ...ENDED, status: "done" as const }],
      ["a holder that never ran", { sessionId: "s-old", updatedAt: 1, label: LABEL }],
    ])("%s keeps its position, and the starter is told to message it", async (_case, entry) => {
      seedWorkerStore({ [OLD_WORKER]: entry });
      const result = await takeOver(MANAGER);

      expect(result).toMatchObject({ kind: "refused" });
      expect((result as { message: string }).message).toContain("is idle, not stopped");
      expect(labelOf(OLD_WORKER)).toBe(LABEL);
    });

    it("a stopped holder with a session still running below it keeps its position", async () => {
      seedWorkerStore({ [OLD_WORKER]: ENDED });
      branchLive = true;
      const result = await takeOver(MANAGER);

      expect(result).toMatchObject({ kind: "refused" });
      expect((result as { message: string }).message).toContain("a session below it is still running");
      expect(labelOf(OLD_WORKER)).toBe(LABEL);
    });

    it.each([
      ["a live run", { ...ENDED }, true],
      ["a run still marked running", { ...ENDED, status: "running" as const }, false],
    ])("%s", async (_case, entry, live) => {
      seedWorkerStore({ [OLD_WORKER]: entry });
      if (live) {
        liveRuns.add("s-old");
      }
      const result = await takeOver(MANAGER);

      expect(result).toMatchObject({ kind: "refused" });
      expect((result as { message: string }).message).toContain("stop it first (oc_subagents action=kill)");
      expect(labelOf(OLD_WORKER)).toBe(LABEL);
    });
  });

  it("a race: the holder starts again between the check and the move, so it keeps its label", async () => {
    seedWorkerStore({ [OLD_WORKER]: ENDED });
    let checks = 0;
    // Ended when found; live by the time the store's lock is held.
    const result = await takeOver(MANAGER, { isRunActive: () => ++checks > 1 });

    expect(checks).toBeGreaterThan(1);
    expect(result).toMatchObject({ kind: "refused" });
    expect((result as { message: string }).message).toContain("started again while it was being replaced");
    expect(labelOf(OLD_WORKER)).toBe(LABEL);
  });

  it("the moved label already held by another session refuses rather than doubling a label", async () => {
    seedWorkerStore({ [OLD_WORKER]: ENDED });
    const result = await takeOver(MANAGER, { isLabelTaken: () => true });

    expect(result).toMatchObject({ kind: "refused" });
    expect(labelOf(OLD_WORKER)).toBe(LABEL);
  });
});
