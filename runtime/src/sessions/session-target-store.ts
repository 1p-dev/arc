/**
 * Scoped persistence and point-read owner for `SessionEntry.sessionTarget`.
 *
 * Kept separate from `sessions/session-target.ts` so pure contract/reader callers do not pull
 * `config/sessions` into lightweight chunks.
 *
 * Concurrency & safety guarantees:
 * - Point reads (`SessionStore.get`) and locked single-row partial updates (`SessionStore.update`).
 * - Requires `expectedSessionId` inside the store lock so a late first-start writer cannot bind a
 *   replacement row created by a session reset under the same key (`gateway/session-reset-service.ts`).
 * - Write-once and idempotent: retrying an identical target selection with a different `recordedAt`
 *   succeeds without rewriting the row; any conflicting target or corrupt existing target is refused.
 */

import { loadConfig, type PlayerOneConfig } from "../config/config.js";
import { resolveStorePath, SessionStore } from "../config/sessions.js";
import { sessionsDbReady } from "../config/sessions/sessions-db.js";
import type { HarnessChosenBy, SessionTarget } from "../config/sessions/types.js";
import { isValidAgentId, parseAgentSessionKey } from "../routing/session-key.js";
import {
  isSameSessionTarget,
  readSessionTarget,
  type SessionTargetErrorCode,
  type SessionTargetReadResult,
  validateSessionTargetForEntry,
} from "./session-target.js";

export type StoredSessionTargetReadResult = SessionTargetReadResult | { status: "unreadable"; error: string };

export type SessionTargetWriteErrorCode =
  | SessionTargetErrorCode
  | "invalid_session_id"
  | "session_not_found"
  | "session_id_mismatch";

export type SessionTargetWriteResult =
  | { ok: true; target: SessionTarget; created: boolean }
  | { ok: false; code: SessionTargetWriteErrorCode; error: string };

function resolveTargetStorePath(params: {
  sessionKey: string;
  cfg?: PlayerOneConfig;
  storePath?: string;
}): { ok: true; sessionKey: string; storePath: string } | { ok: false; code: "invalid_session_key"; error: string } {
  const trimmed = params.sessionKey.trim();
  const parsed = parseAgentSessionKey(trimmed);
  if (!trimmed || !parsed || !isValidAgentId(parsed.agentId)) {
    return {
      ok: false,
      code: "invalid_session_key",
      error: "sessionKey must be a valid canonical agent session key.",
    };
  }
  const storePath =
    params.storePath ??
    resolveStorePath((params.cfg ?? loadConfig()).session?.store, {
      agentId: parsed.agentId,
    });
  return { ok: true, sessionKey: trimmed.toLowerCase(), storePath };
}

/**
 * Point-read and validate `SessionEntry.sessionTarget` for `sessionKey`.
 *
 * Returns `{ status: "absent" }` when the session or its target is absent (preserving legacy
 * behavior), `{ status: "unreadable" }` if the SQLite store is unavailable, and
 * `{ status: "invalid", ... }` if the stored target is malformed or conflicts with session metadata.
 */
export function readStoredSessionTarget(params: {
  sessionKey: string;
  cfg?: PlayerOneConfig;
  storePath?: string;
}): StoredSessionTargetReadResult {
  const resolved = resolveTargetStorePath(params);
  if (!resolved.ok) {
    return { status: "invalid", code: resolved.code, error: resolved.error };
  }
  const entry = SessionStore.get(resolved.storePath, resolved.sessionKey);
  if (!sessionsDbReady() && !entry) {
    return { status: "unreadable", error: "Session store is unavailable." };
  }
  return readSessionTarget({ sessionKey: resolved.sessionKey, entry });
}

/**
 * Commit a validated `SessionTarget` onto an existing session row under the store lock.
 *
 * Requires `expectedSessionId` to match the row's current `sessionId` inside the lock so a late
 * first-start writer cannot bind a replacement row minted by a reset under the same key.
 * Retrying an identical selection (even with a newer `recordedAt`) returns `{ ok: true, created: false }`
 * with the stored target, and writes only a `harnessChosenBy` the row doesn't have yet.
 */
export async function writeSessionTarget(params: {
  sessionKey: string;
  expectedSessionId: string;
  target: SessionTarget;
  /** What chose the target's harness: written with it, or beside the same target on a row that has no answer yet. */
  harnessChosenBy?: HarnessChosenBy;
  cfg?: PlayerOneConfig;
  storePath?: string;
}): Promise<SessionTargetWriteResult> {
  const resolved = resolveTargetStorePath(params);
  if (!resolved.ok) {
    return { ok: false, code: resolved.code, error: resolved.error };
  }
  const expectedSessionId = typeof params.expectedSessionId === "string" ? params.expectedSessionId.trim() : "";
  if (!expectedSessionId) {
    return {
      ok: false,
      code: "invalid_session_id",
      error: "expectedSessionId must be a non-empty string.",
    };
  }
  const validated = validateSessionTargetForEntry({
    sessionKey: resolved.sessionKey,
    target: params.target,
  });
  if (!validated.ok) {
    return validated;
  }

  let outcome: SessionTargetWriteResult | undefined;
  const updated = await SessionStore.update(resolved.storePath, resolved.sessionKey, async (current) => {
    const currentSessionId = typeof current.sessionId === "string" ? current.sessionId.trim() : "";
    if (!currentSessionId || currentSessionId !== expectedSessionId) {
      outcome = {
        ok: false,
        code: "session_id_mismatch",
        error: `Session "${resolved.sessionKey}" now has sessionId "${currentSessionId || "missing"}", not expected "${expectedSessionId}".`,
      };
      return null;
    }

    if (current.sessionTarget !== undefined) {
      const existingRead = readSessionTarget({ sessionKey: resolved.sessionKey, entry: current });
      if (existingRead.status !== "valid") {
        outcome = {
          ok: false,
          code: "existing_target_invalid",
          error:
            existingRead.status === "invalid"
              ? `Existing stored session target is invalid: ${existingRead.error}`
              : "Existing stored session target could not be read.",
        };
        return null;
      }
      if (isSameSessionTarget(existingRead.target, validated.target)) {
        // Identical semantic selection (possibly with another recordedAt): return stored target without rewriting.
        outcome = { ok: true, target: existingRead.target, created: false };
        // `sessions.create` records the target of a teammate start on Arc, and this what chose it.
        return params.harnessChosenBy && current.harnessChosenBy === undefined
          ? { harnessChosenBy: params.harnessChosenBy }
          : null;
      }
      outcome = {
        ok: false,
        code: "target_conflict",
        error: "Session already has a different execution target; a different target requires a new session.",
      };
      return null;
    }

    const entryCheck = validateSessionTargetForEntry({
      sessionKey: resolved.sessionKey,
      target: validated.target,
      entry: current,
    });
    if (!entryCheck.ok) {
      outcome = entryCheck;
      return null;
    }

    outcome = { ok: true, target: entryCheck.target, created: true };
    return {
      sessionTarget: entryCheck.target,
      ...(params.harnessChosenBy ? { harnessChosenBy: params.harnessChosenBy } : {}),
    };
  });

  if (outcome) {
    return outcome;
  }
  if (updated === null) {
    return {
      ok: false,
      code: "session_not_found",
      error: `Session "${resolved.sessionKey}" does not exist.`,
    };
  }
  return {
    ok: false,
    code: "invalid_target",
    error: "Session target write completed without a resolved outcome.",
  };
}
