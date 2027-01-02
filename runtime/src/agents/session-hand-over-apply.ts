/**
 * Give a session just created by `teammate` start what its creator handed it
 * (`sessions/session-hand-over.ts`), through the one pins implementation
 * (`pins/pins-service.ts`), recorded as the creator's. Called once the row
 * exists and its project is set, before its first message is delivered,
 * inside the start's own rollback, so everything is in place for its first
 * model call and a refusal leaves no session behind.
 */
import type { PlayerOneConfig } from "../config/config.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { HAND_OVER_LEFT_UNDONE, isEmptyHandOver, type SessionHandOver } from "../sessions/session-hand-over.js";
import { pinHandOver } from "./pins/pins-service.js";
import { readPinTargetEntry } from "./pins/pins-store.js";
import { storedOwnerMarkCounts } from "./tools/policy/inside-session.js";

const log = createSubsystemLogger("agents/session-hand-over");

export type ApplySessionHandOver = typeof applySessionHandOver;

/** What a start that pinned everything tells its caller: the 64 KB warning, and a toolset's tools left out. */
export type HandOverNotes = { warning?: string; toolsNotLoaded?: Array<{ name: string; reason: string }> };

export async function applySessionHandOver(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
  handOver: SessionHandOver;
  /** The creating session: the pins are recorded as its. */
  pinnedBy: string;
  /** Which creation path is writing, for the log. */
  caller: string;
}): Promise<({ ok: true } & HandOverNotes) | { ok: false; message: string }> {
  if (isEmptyHandOver(params.handOver)) {
    return { ok: true };
  }
  const label = readPinTargetEntry(params.pinnedBy)?.label;
  const result = await pinHandOver(
    {
      cfg: params.cfg,
      sessionKey: params.sessionKey,
      self: false,
      pinnedBy: { sessionKey: params.pinnedBy, ...(label ? { label } : {}) },
      ownerRuns: storedOwnerMarkCounts(params.sessionKey, readPinTargetEntry(params.sessionKey)),
      now: Date.now(),
    },
    params.handOver,
  );
  log.info(result.ok ? "hand-over saved" : "hand-over refused", {
    evt: result.ok ? "session-hand-over" : "session-hand-over-refused",
    session: params.sessionKey,
    caller: params.caller,
  });
  return result.ok ? result : { ok: false, message: `${result.message} ${HAND_OVER_LEFT_UNDONE}` };
}
