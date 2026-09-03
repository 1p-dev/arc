/**
 * Update gate: the canonical walkthrough conversation.
 *
 * One chat owns the walkthrough for a target version, so a reload resumes the
 * operator's actual thread instead of opening an empty one and offering them a
 * takeover of their own session. Minted once per version and dropped with the
 * rest of the entry when the gate clears, so every release gets its own
 * walkthrough chat and the previous one stays in history.
 */

import { randomUUID } from "crypto";
import { readUpdateDb, updateDbPath, writeUpdateDb } from "./db.js";
import { serializeLockOp } from "./lock.js";
import { compareSemver } from "./semver.js";
import type { UpdateDb, UpdateWalkthroughSession } from "./types.js";

/** Defensive extraction: anything malformed is treated as unset (re-minted). */
export function readWalkthroughSession(db: UpdateDb | null): UpdateWalkthroughSession | null {
  const s = db?.walkthroughSession;
  if (!s || typeof s !== "object") {
    return null;
  }
  if (typeof s.sessionKey !== "string" || s.sessionKey.length === 0) {
    return null;
  }
  if (typeof s.targetVersion !== "string" || s.targetVersion.length === 0) {
    return null;
  }
  return s;
}

/** A walkthrough session belongs to one release, never to later ones. */
export function isWalkthroughSessionForVersion(session: UpdateWalkthroughSession, targetVersion: string): boolean {
  return compareSemver(session.targetVersion, targetVersion) === 0;
}

/**
 * Return the canonical walkthrough session key for `targetVersion`, minting and
 * persisting one on first use. Idempotent: every later call (every poll, every
 * tab, every reload) reads the same key back without writing.
 *
 * Shares the lock chain so a mint cannot interleave with a lock write or a
 * terminal clear and resurrect a stale snapshot of the db.
 *
 * Degrades to `null` on any failure -- the caller falls back to a per-load key,
 * which is the pre-canonical behavior, so a mint problem can never block the
 * walkthrough.
 */
export async function ensureWalkthroughSessionKey(params: {
  mainWorkspace: string;
  targetVersion: string;
}): Promise<string | null> {
  return serializeLockOp(async () => {
    const dbPath = updateDbPath(params.mainWorkspace);
    const db = await readUpdateDb(dbPath).catch(() => null);
    // No state file to anchor the session to: do not invent a db here, that is
    // the seeding path's job and a wrong write corrupts gate state.
    if (!db) {
      return null;
    }

    const existing = readWalkthroughSession(db);
    if (existing && isWalkthroughSessionForVersion(existing, params.targetVersion)) {
      return existing.sessionKey;
    }

    // Same shape the UI's chat kickoff mints, so the key round-trips through
    // the /chat/agent/main/aa/<uuid> route and reaches the runtime verbatim.
    const sessionKey = `agent:main:aa:${randomUUID()}`;
    await writeUpdateDb(dbPath, {
      ...db,
      walkthroughSession: {
        sessionKey,
        targetVersion: params.targetVersion,
        createdAt: new Date().toISOString(),
      },
    });
    return sessionKey;
  }).catch(() => null);
}
