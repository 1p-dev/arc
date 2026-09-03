/**
 * Update gate: the single-run walkthrough lock.
 *
 * Stops two sessions running the walkthrough at once -- two UpdateGate tabs, or
 * a mid-run reload, each auto-start one (observed live 2026-07-06). Acquired by
 * `site_admin(begin_update)`, heartbeat-refreshed by the holder's prompt
 * builds, honored only while fresh, released by any terminal write.
 *
 * EVERY FAILURE MODE HERE DEGRADES OPEN. A malformed lock is no lock, an
 * unparseable stamp is stale, a missing db acquires without persisting, and a
 * failed heartbeat only expires the lock early. The worst outcome this design
 * permits is the double-run it was built to reduce; the outcome it refuses is a
 * tenant that can never update.
 */

import { readUpdateDb, updateDbPath, writeUpdateDb } from "./db.js";
import { compareSemver } from "./semver.js";
import type { BeginUpdateResult, UpdateDb, UpdateWalkthroughLock } from "./types.js";

/** Holder inactive this long -> lock expired. Sized to survive a long tool run
 *  or an operator reading the preview, but short enough that a crashed tab
 *  frees the walkthrough within one coffee break. */
export const UPDATE_LOCK_STALE_MS = 15 * 60_000;
/** lastSeenAt this far in the FUTURE -> clock skew / corrupt stamp -> not fresh. */
const UPDATE_LOCK_SKEW_TOLERANCE_MS = 5 * 60_000;
/** Heartbeat refresh writes at most once a minute (the holder builds prompts
 *  far more often than that mid-walkthrough). */
const UPDATE_LOCK_REFRESH_THROTTLE_MS = 60_000;

/** Defensive lock extraction: anything malformed is treated as no lock. */
export function readLock(db: UpdateDb | null): UpdateWalkthroughLock | null {
  const l = db?.inProgress;
  if (!l || typeof l !== "object") {
    return null;
  }
  if (typeof l.sessionKey !== "string" || l.sessionKey.length === 0) {
    return null;
  }
  if (typeof l.startedAt !== "string" || typeof l.lastSeenAt !== "string") {
    return null;
  }
  return l;
}

/** Fresh = holder seen recently AND the stamp is not from the future.
 *  Unparseable stamps are stale. Stale locks are simply ignored everywhere --
 *  that is the whole "can't get stuck" guarantee. */
export function isUpdateLockFresh(lock: UpdateWalkthroughLock, nowMs: number): boolean {
  const seen = Date.parse(lock.lastSeenAt);
  if (!Number.isFinite(seen)) {
    return false;
  }
  if (seen > nowMs + UPDATE_LOCK_SKEW_TOLERANCE_MS) {
    return false;
  }
  return nowMs - seen < UPDATE_LOCK_STALE_MS;
}

/** A lock serializes one release walkthrough, not every future release. */
export function isUpdateLockForVersion(
  lock: UpdateWalkthroughLock,
  targetVersion: string,
): lock is UpdateWalkthroughLock & { targetVersion: string } {
  return (
    typeof lock.targetVersion === "string" &&
    lock.targetVersion.length > 0 &&
    compareSemver(lock.targetVersion, targetVersion) === 0
  );
}

export function minutesSince(iso: string, nowMs: number): number {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) {
    return -1;
  }
  return Math.max(0, Math.round((nowMs - t) / 60_000));
}

/** Serialize lock check-and-set ops so two near-simultaneous prompt builds /
 *  begin_update calls in this single-process runtime can't both read "no
 *  lock" before either writes. Failures don't poison the chain.
 *
 *  A plain module singleton: the runtime evaluates this module once, so the
 *  globalThis slot the plugin needed to defeat its own multiple evaluations is
 *  not required here. */
let lockOpChain: Promise<unknown> = Promise.resolve();
export function serializeLockOp<T>(fn: () => Promise<T>): Promise<T> {
  const next = lockOpChain.then(fn, fn);
  lockOpChain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

/**
 * Claim the update walkthrough for a session. Called by
 * `site_admin(action: "begin_update")` at the start of every walkthrough
 * (the main-update skill's Step 0).
 *
 * Acquires when the lock is free, expired, malformed, or already this
 * session's; refuses when another session holds a FRESH lock unless `force`
 * (the operator explicitly asked to take over). Preserves every other field
 * of update-db.json.
 *
 * Degrades OPEN: a missing update-db.json (only possible if someone deleted
 * boot-seeded state) acquires without persisting -- a lock corner case must
 * never block the walkthrough itself.
 */
export async function beginUpdateWalkthrough(params: {
  mainWorkspace: string;
  sessionKey: string;
  targetVersion: string;
  force?: boolean;
}): Promise<BeginUpdateResult> {
  return serializeLockOp(async () => {
    const dbPath = updateDbPath(params.mainWorkspace);
    const db = await readUpdateDb(dbPath).catch(() => null);
    const now = Date.now();

    if (!db) {
      // No state file to anchor the lock to (deleted by hand?). Proceed
      // unlocked rather than inventing a db that could corrupt gate state.
      return { acquired: true, startedAt: new Date(now).toISOString(), tookOver: "none" };
    }

    const lock = readLock(db);
    const targetsCurrentVersion = lock ? isUpdateLockForVersion(lock, params.targetVersion) : false;
    const isOwn = targetsCurrentVersion && lock?.sessionKey === params.sessionKey;
    const fresh = lock ? isUpdateLockFresh(lock, now) : false;

    if (lock && targetsCurrentVersion && !isOwn && fresh && !params.force) {
      return {
        acquired: false,
        heldBySessionKey: lock.sessionKey,
        heldForMinutes: minutesSince(lock.startedAt, now),
        lastActiveMinutes: minutesSince(lock.lastSeenAt, now),
      };
    }

    const startedAt = isOwn && lock ? lock.startedAt : new Date(now).toISOString();
    const tookOver: "none" | "own" | "stale" | "superseded" | "forced" = !lock
      ? "none"
      : !targetsCurrentVersion
        ? "superseded"
        : isOwn
          ? "own"
          : fresh
            ? "forced"
            : "stale";
    await writeUpdateDb(dbPath, {
      ...db,
      inProgress: {
        sessionKey: params.sessionKey,
        targetVersion: params.targetVersion,
        startedAt,
        lastSeenAt: new Date(now).toISOString(),
      },
    });
    return { acquired: true, startedAt, tookOver };
  });
}

/**
 * Heartbeat: refresh lastSeenAt when THIS session holds the lock. Called from
 * the prompt-build path on the holder's turns, throttled to one write per
 * minute. Best-effort -- never throws (a failed heartbeat at worst lets the
 * lock expire early, which degrades open).
 */
export async function refreshUpdateLockIfMine(params: {
  mainWorkspace: string;
  sessionKey: string;
  targetVersion: string;
}): Promise<void> {
  await serializeLockOp(async () => {
    const dbPath = updateDbPath(params.mainWorkspace);
    const db = await readUpdateDb(dbPath).catch(() => null);
    const lock = readLock(db);
    if (!db || !lock || lock.sessionKey !== params.sessionKey || !isUpdateLockForVersion(lock, params.targetVersion)) {
      return;
    }
    const now = Date.now();
    const seen = Date.parse(lock.lastSeenAt);
    if (Number.isFinite(seen) && now - seen < UPDATE_LOCK_REFRESH_THROTTLE_MS && seen <= now) {
      return;
    }
    await writeUpdateDb(dbPath, {
      ...db,
      inProgress: { ...lock, lastSeenAt: new Date(now).toISOString() },
    });
  }).catch(() => {});
}
