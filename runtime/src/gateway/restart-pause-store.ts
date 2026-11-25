/**
 * What the runtime remembers of a session the restart-loop safeguard paused
 * (`active-runs.ts`, A-1125-32): that it is paused, in which recovery chain,
 * and who released it and when, so that a second loop soon after a release is
 * told apart from a first one. Frank's rule (25 Nov 2026 15:14): the session's
 * lead, or the operator's chat passing on his word, can release a pause once;
 * the same session looping again within a day is his to release alone.
 *
 * One small file beside `active-runs.json`, written atomically with mode 0600
 * and best-effort like it: a failure to write is logged and never thrown into
 * the recovery path. Values only, no secrets, bounded to the newest
 * `MAX_PAUSES` sessions.
 */

import fs from "node:fs";
import path from "node:path";
import { resolveStateDir } from "../config/paths.js";
import { createSubsystemLogger } from "../logging/subsystem.js";

const log = createSubsystemLogger("restart-pause");

/** A pause this soon after a release is a loop again, which only the operator releases. */
export const RELEASE_LOOP_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_PAUSES = 200;

export type RestartPause = {
  sessionKey: string;
  /** The consecutive recovery restarts the pause was noted at (3, or more when the runtime stopped resuming). */
  restartCount: number;
  /** The recovery chain it belongs to: a pause in another chain is another pause. */
  rootRunId: string;
  pausedAt: number;
  /** The session was released within `RELEASE_LOOP_WINDOW_MS` before this pause: only the operator can release it. */
  operatorOnly: boolean;
  releasedAt?: number;
  /** The session key of the session that released it. */
  releasedBy?: string;
};

type Pauses = Record<string, RestartPause>;

function pausesPath(): string {
  return path.join(resolveStateDir(), "restart-pauses.json");
}

function isStoredPause(value: unknown): value is RestartPause {
  if (!value || typeof value !== "object") {
    return false;
  }
  const r = value as Record<string, unknown>;
  return (
    typeof r.sessionKey === "string" &&
    typeof r.rootRunId === "string" &&
    typeof r.restartCount === "number" &&
    typeof r.pausedAt === "number" &&
    typeof r.operatorOnly === "boolean" &&
    (r.releasedAt === undefined || typeof r.releasedAt === "number") &&
    (r.releasedBy === undefined || typeof r.releasedBy === "string")
  );
}

function readPauses(): Pauses {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(pausesPath(), "utf-8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    return Object.fromEntries(Object.entries(parsed).filter(([, value]) => isStoredPause(value)));
  } catch {
    return {};
  }
}

function writePauses(pauses: Pauses): void {
  const file = pausesPath();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const newest = Object.values(pauses)
      .toSorted((left, right) => right.pausedAt - left.pausedAt)
      .slice(0, MAX_PAUSES);
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(newest.map((pause) => [pause.sessionKey, pause]))), {
      encoding: "utf-8",
      mode: 0o600,
    });
    fs.renameSync(tmp, file);
  } catch (err) {
    log.warn(`failed to write restart pauses: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function readPause(sessionKey: string): RestartPause | undefined {
  return readPauses()[sessionKey];
}

/** Whether the session was released less than `RELEASE_LOOP_WINDOW_MS` before `now`. */
export function releasedWithinWindow(sessionKey: string, now: number = Date.now()): boolean {
  const releasedAt = readPause(sessionKey)?.releasedAt;
  return releasedAt !== undefined && now - releasedAt < RELEASE_LOOP_WINDOW_MS;
}

/**
 * Notes that the safeguard paused the session. Idempotent for one recovery
 * chain: the first time is kept and the count only rises. A pause in another
 * chain replaces the old record, and is the operator's alone to release when
 * the old one was released within the window.
 */
export function notePause(params: {
  sessionKey: string;
  restartCount: number;
  rootRunId: string;
  now?: number;
}): RestartPause {
  const now = params.now ?? Date.now();
  const pauses = readPauses();
  const previous = pauses[params.sessionKey];
  if (previous && previous.rootRunId === params.rootRunId) {
    const raised = { ...previous, restartCount: Math.max(previous.restartCount, params.restartCount) };
    if (raised.restartCount !== previous.restartCount) {
      pauses[params.sessionKey] = raised;
      writePauses(pauses);
    }
    return raised;
  }
  const pause: RestartPause = {
    sessionKey: params.sessionKey,
    restartCount: params.restartCount,
    rootRunId: params.rootRunId,
    pausedAt: now,
    operatorOnly: previous?.releasedAt !== undefined && now - previous.releasedAt < RELEASE_LOOP_WINDOW_MS,
  };
  pauses[params.sessionKey] = pause;
  writePauses(pauses);
  return pause;
}

/** Marks the session's pause released by `releasedBy`. Nothing is written for a session with no pause. */
export function markReleased(params: { sessionKey: string; releasedBy: string; now?: number }): void {
  const pauses = readPauses();
  const pause = pauses[params.sessionKey];
  if (!pause) {
    return;
  }
  pauses[params.sessionKey] = { ...pause, releasedAt: params.now ?? Date.now(), releasedBy: params.releasedBy };
  writePauses(pauses);
}
