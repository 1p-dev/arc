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
  /**
   * When the latest release before this pause was, carried over from the pause this one replaced, so a pause that
   * follows an unreleased one (an operator-only pause) is still measured from the release.
   */
  lastReleasedAt?: number;
  /** A run other than the recovery turn started after the pause: the session moved on, so there is nothing to release. */
  resumedAt?: number;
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
    (r.releasedBy === undefined || typeof r.releasedBy === "string") &&
    (r.lastReleasedAt === undefined || typeof r.lastReleasedAt === "number") &&
    (r.resumedAt === undefined || typeof r.resumedAt === "number")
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

/** The latest release of the session, in this pause or carried from an earlier one. */
function latestRelease(pause: RestartPause | undefined): number | undefined {
  const times = [pause?.releasedAt, pause?.lastReleasedAt].filter((time): time is number => time !== undefined);
  return times.length > 0 ? Math.max(...times) : undefined;
}

/** Whether the session was released less than `RELEASE_LOOP_WINDOW_MS` before `now`. */
export function releasedWithinWindow(sessionKey: string, now: number = Date.now()): boolean {
  const releasedAt = latestRelease(readPause(sessionKey));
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
  const lastReleasedAt = latestRelease(previous);
  const pause: RestartPause = {
    sessionKey: params.sessionKey,
    restartCount: params.restartCount,
    rootRunId: params.rootRunId,
    pausedAt: now,
    operatorOnly: lastReleasedAt !== undefined && now - lastReleasedAt < RELEASE_LOOP_WINDOW_MS,
    ...(lastReleasedAt !== undefined ? { lastReleasedAt } : {}),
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

/**
 * Takes a release back: it did not go through, so the pause is still the lead's to release. A retry of an earlier
 * release that was stuck puts that one's time back instead of clearing it.
 */
export function clearRelease(sessionKey: string, previousReleasedAt?: number): void {
  const pauses = readPauses();
  const pause = pauses[sessionKey];
  if (!pause || pause.releasedAt === undefined) {
    return;
  }
  const { releasedAt: _releasedAt, releasedBy: _releasedBy, ...rest } = pause;
  pauses[sessionKey] = previousReleasedAt === undefined ? rest : { ...rest, releasedAt: previousReleasedAt };
  writePauses(pauses);
}

/**
 * Notes that the operator wrote in the session's chat after the pause: nothing is left to release. Called at every
 * operator turn, so it reads nothing when no pause was ever noted.
 */
export function markResumed(sessionKey: string, now: number = Date.now()): void {
  if (!fs.existsSync(pausesPath())) {
    return;
  }
  const pauses = readPauses();
  const pause = pauses[sessionKey];
  if (!pause || pause.resumedAt !== undefined) {
    return;
  }
  pauses[sessionKey] = { ...pause, resumedAt: now };
  writePauses(pauses);
}
