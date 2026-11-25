import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearRelease,
  markReleased,
  markResumed,
  notePause,
  RELEASE_LOOP_WINDOW_MS,
  readPause,
  releasedWithinWindow,
} from "./restart-pause-store.js";

/**
 * What the runtime remembers of a session the restart-loop safeguard paused
 * (A-1125-32): that it is paused, in which recovery chain, who released it and
 * when, so that a second loop soon after a release can be told apart from a
 * first one.
 */

const SESSION = "agent:arc-coder:acp:worker-1";
const HOUR_MS = 60 * 60 * 1000;
const T0 = Date.UTC(2026, 10, 25, 12, 0, 0);

let stateDir: string;
let previousStateDir: string | undefined;

beforeEach(() => {
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-restart-pause-"));
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
});

afterEach(() => {
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("noting a pause", () => {
  it("remembers a session paused at the third consecutive restart, with its chain", () => {
    notePause({ sessionKey: SESSION, restartCount: 3, rootRunId: "run-1", now: T0 });
    expect(readPause(SESSION)).toEqual({
      sessionKey: SESSION,
      restartCount: 3,
      rootRunId: "run-1",
      pausedAt: T0,
      operatorOnly: false,
    });
  });

  it("is idempotent for one chain: noting it again keeps the first time, and raises the count", () => {
    notePause({ sessionKey: SESSION, restartCount: 3, rootRunId: "run-1", now: T0 });
    notePause({ sessionKey: SESSION, restartCount: 3, rootRunId: "run-1", now: T0 + HOUR_MS });
    notePause({ sessionKey: SESSION, restartCount: 4, rootRunId: "run-1", now: T0 + 2 * HOUR_MS });
    expect(readPause(SESSION)).toMatchObject({ pausedAt: T0, restartCount: 4 });
  });

  it("keeps the file private and writes it atomically", () => {
    notePause({ sessionKey: SESSION, restartCount: 3, rootRunId: "run-1", now: T0 });
    const file = path.join(stateDir, "restart-pauses.json");
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.existsSync(`${file}.tmp`)).toBe(false);
  });

  it("reads a corrupt file as no pauses, and writes over it", () => {
    fs.writeFileSync(path.join(stateDir, "restart-pauses.json"), "{not json");
    expect(readPause(SESSION)).toBeUndefined();
    notePause({ sessionKey: SESSION, restartCount: 3, rootRunId: "run-1", now: T0 });
    expect(readPause(SESSION)).toMatchObject({ rootRunId: "run-1" });
  });

  it("keeps at most 200 sessions, dropping the oldest pauses", () => {
    for (let i = 0; i < 205; i += 1) {
      notePause({ sessionKey: `agent:main:s${i}`, restartCount: 3, rootRunId: `r${i}`, now: T0 + i });
    }
    expect(readPause("agent:main:s0")).toBeUndefined();
    expect(readPause("agent:main:s204")).toBeDefined();
  });
});

describe("a release and the loop that follows it", () => {
  it("marks a pause released, by whom and when", () => {
    notePause({ sessionKey: SESSION, restartCount: 3, rootRunId: "run-1", now: T0 });
    markReleased({ sessionKey: SESSION, releasedBy: "agent:main:lead", now: T0 + HOUR_MS });
    expect(readPause(SESSION)).toMatchObject({ releasedAt: T0 + HOUR_MS, releasedBy: "agent:main:lead" });
    expect(releasedWithinWindow(SESSION, T0 + 2 * HOUR_MS)).toBe(true);
  });

  it("a pause in a new chain within 24 hours of a release is the operator's alone to release", () => {
    notePause({ sessionKey: SESSION, restartCount: 3, rootRunId: "run-1", now: T0 });
    markReleased({ sessionKey: SESSION, releasedBy: "agent:main:lead", now: T0 + HOUR_MS });
    notePause({ sessionKey: SESSION, restartCount: 3, rootRunId: "run-2", now: T0 + 2 * HOUR_MS });
    expect(readPause(SESSION)).toMatchObject({ rootRunId: "run-2", operatorOnly: true });
    expect(readPause(SESSION)?.releasedAt).toBeUndefined();
  });

  it("a pause 24 hours or more after a release is a first pause again", () => {
    notePause({ sessionKey: SESSION, restartCount: 3, rootRunId: "run-1", now: T0 });
    markReleased({ sessionKey: SESSION, releasedBy: "agent:main:lead", now: T0 + HOUR_MS });
    expect(releasedWithinWindow(SESSION, T0 + HOUR_MS + RELEASE_LOOP_WINDOW_MS)).toBe(false);
    notePause({ sessionKey: SESSION, restartCount: 3, rootRunId: "run-2", now: T0 + HOUR_MS + RELEASE_LOOP_WINDOW_MS });
    expect(readPause(SESSION)).toMatchObject({ rootRunId: "run-2", operatorOnly: false });
  });

  it("a session never released has no window", () => {
    expect(releasedWithinWindow(SESSION, T0)).toBe(false);
  });
});

describe("the release window survives a pause that was never released", () => {
  it("measures a third pause from the release before the second, which only the operator could lift", () => {
    notePause({ sessionKey: SESSION, restartCount: 3, rootRunId: "run-1", now: T0 });
    markReleased({ sessionKey: SESSION, releasedBy: "agent:main:lead", now: T0 + HOUR_MS });
    notePause({ sessionKey: SESSION, restartCount: 3, rootRunId: "run-2", now: T0 + 2 * HOUR_MS });
    notePause({ sessionKey: SESSION, restartCount: 3, rootRunId: "run-3", now: T0 + 3 * HOUR_MS });
    expect(readPause(SESSION)).toMatchObject({ rootRunId: "run-3", operatorOnly: true, lastReleasedAt: T0 + HOUR_MS });
    expect(releasedWithinWindow(SESSION, T0 + 3 * HOUR_MS)).toBe(true);
  });

  it("is a first pause again once the release is a day old, however many pauses came between", () => {
    notePause({ sessionKey: SESSION, restartCount: 3, rootRunId: "run-1", now: T0 });
    markReleased({ sessionKey: SESSION, releasedBy: "agent:main:lead", now: T0 + HOUR_MS });
    notePause({ sessionKey: SESSION, restartCount: 3, rootRunId: "run-2", now: T0 + 2 * HOUR_MS });
    notePause({ sessionKey: SESSION, restartCount: 3, rootRunId: "run-3", now: T0 + HOUR_MS + RELEASE_LOOP_WINDOW_MS });
    expect(readPause(SESSION)).toMatchObject({ rootRunId: "run-3", operatorOnly: false });
  });
});

describe("a pause that ended, and a release that did not land", () => {
  it("notes that a run started after the pause, once", () => {
    notePause({ sessionKey: SESSION, restartCount: 3, rootRunId: "run-1", now: T0 });
    markResumed(SESSION, T0 + HOUR_MS);
    markResumed(SESSION, T0 + 2 * HOUR_MS);
    expect(readPause(SESSION)).toMatchObject({ resumedAt: T0 + HOUR_MS });
  });

  it("reads and writes nothing for a session that was never paused", () => {
    markResumed(SESSION, T0);
    expect(fs.existsSync(path.join(stateDir, "restart-pauses.json"))).toBe(false);
    notePause({ sessionKey: "agent:main:other", restartCount: 3, rootRunId: "run-9", now: T0 });
    markResumed(SESSION, T0);
    expect(readPause(SESSION)).toBeUndefined();
  });

  it("puts an earlier release time back when a retry of it fails", () => {
    notePause({ sessionKey: SESSION, restartCount: 3, rootRunId: "run-1", now: T0 });
    markReleased({ sessionKey: SESSION, releasedBy: "agent:main:lead", now: T0 + HOUR_MS });
    markReleased({ sessionKey: SESSION, releasedBy: "agent:main:lead", now: T0 + 2 * HOUR_MS });
    clearRelease(SESSION, T0 + HOUR_MS);
    expect(readPause(SESSION)?.releasedAt).toBe(T0 + HOUR_MS);
  });

  it("takes a release back, so the pause is the lead's to release again", () => {
    notePause({ sessionKey: SESSION, restartCount: 3, rootRunId: "run-1", now: T0 });
    markReleased({ sessionKey: SESSION, releasedBy: "agent:main:lead", now: T0 + HOUR_MS });
    clearRelease(SESSION);
    expect(readPause(SESSION)?.releasedAt).toBeUndefined();
    expect(readPause(SESSION)?.releasedBy).toBeUndefined();
  });
});
