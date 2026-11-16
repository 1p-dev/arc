/**
 * The store side of pins: read a session's row and write its `pins` field,
 * through the store's partial-update path, as `tools_load` and `skills_load`
 * write, so a stale run-end snapshot cannot put the old list back
 * (`merge-load-state.ts`). Each write drops a skill or tool record whose name
 * has left its loader's store.
 */
import { isDeepStrictEqual } from "node:util";
import type { PlayerOneConfig } from "../../config/config.js";
import { SessionStore } from "../../config/sessions.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { loadSessionEntry, resolveGatewaySessionStoreTarget } from "../../gateway/session-utils.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { readSessionPins, type SessionPin, withoutStaleLoaded } from "../../sessions/session-pins.js";

const log = createSubsystemLogger("agents/pins");

/** The session's stored row, or undefined when it has none. */
export function readPinTargetEntry(sessionKey: string): SessionEntry | undefined {
  return loadSessionEntry(sessionKey).entry;
}

export type PinsWrite = { ok: true; pins: SessionPin[] } | { ok: false; message: string };

/**
 * Change a session's pins under the store's lock. `change` gets the pins as
 * stored now (migrated) and the row, and returns the next list, or null to
 * leave them as they are.
 */
export async function writeSessionPins(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
  change: (pins: SessionPin[], entry: SessionEntry) => SessionPin[] | null;
}): Promise<PinsWrite> {
  let pins: SessionPin[] | undefined;
  try {
    const target = resolveGatewaySessionStoreTarget({ cfg: params.cfg, key: params.sessionKey });
    await SessionStore.update(target.storePath, target.canonicalKey, async (existing) => {
      const current = readSessionPins(existing);
      const changed = params.change(current, existing);
      const next = withoutStaleLoaded(changed ?? current, {
        skills: existing.loadedSkills ?? [],
        tools: existing.loadedTools ?? [],
      });
      pins = next;
      if (isDeepStrictEqual(next, existing.pins) || (next.length === 0 && existing.pins === undefined)) {
        return null;
      }
      return { pins: next.length > 0 ? next : undefined };
    });
  } catch (error) {
    // The cause goes to the log; the caller is told in plain words, never the
    // raw error, which can name a store path (review of lane D, finding 8).
    log.warn("pins not saved", {
      evt: "pins-write-failed",
      session: params.sessionKey,
      error: error instanceof Error ? error.message : String(error),
    });
    return { ok: false, message: "The pins could not be saved." };
  }
  return pins ? { ok: true, pins } : { ok: false, message: "The session has no stored record." };
}
