/**
 * Who is calling the model endpoint, when the caller is a coding harness.
 *
 * Every request carries the key it was issued, and the key names its session: the endpoint
 * resolves it here, per request, to the session, the harness that session runs, its place
 * in the arc and its project (Frank, 2026-11-17: "the endpoint [should] tell which harness is
 * running ... that way we can route for those harnesses exactly"). Nothing the harness sends
 * is read, so nothing it sends can name another harness's routing; a request whose key is not
 * a seat key resolves to nothing and the endpoint serves it as it always did.
 *
 * Fails open: a read that cannot be made resolves to no harness, and the request is served by
 * the plain walk. A routing refinement never turns a request away.
 */

import { harnessWaitOf } from "../../acp/harness-wait.js";
import { HARNESS_SCOPE_PREFIX } from "../../agents/harness-scope.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { readSeatKeyRow } from "../../seat-keys/store.js";
import type { SeatKeyRow } from "../../seat-keys/types.js";
import { loadSessionEntry } from "../session-utils.lookup.js";

const log = createSubsystemLogger("gateway/harness-pool");

export type HarnessCaller = {
  keyId: string;
  /** The session the key was issued to. */
  sessionKey: string;
  /**
   * The harness the key serves, as the `harness:<name>` routing scope names it: the one a key on a machine was made
   * for (`seat_key` with `harness`, for a harness on a server or a paired computer), else the harness its session runs
   * (`acp.agent`: `claude`, `codex`, ...). Absent when neither names one, for instance a key on a machine made with no
   * harness named: its pool is then the default one.
   */
  harness?: string;
  /** Where the session sits in the arc. */
  position?: { arcTeam?: string; role?: string; label?: string };
  projectId?: string;
  /** The session's row says it is waiting for an account to come back (`acp.waiting`, `acp/harness-wait.ts`). */
  waitingUntil?: number;
};

export type HarnessCallerDeps = {
  seatOf: (keyId: string) => SeatKeyRow | undefined;
  entryOf: (sessionKey: string) => SessionEntry | undefined;
};

const defaultDeps: HarnessCallerDeps = {
  seatOf: readSeatKeyRow,
  entryOf: (sessionKey) => loadSessionEntry(sessionKey).entry,
};

export function resolveHarnessCaller(
  keyId: string | undefined,
  deps: HarnessCallerDeps = defaultDeps,
): HarnessCaller | undefined {
  if (!keyId) {
    return undefined;
  }
  try {
    const seat = deps.seatOf(keyId);
    // A seat that ended names no session any more.
    if (!seat || seat.endedAt !== undefined) {
      return undefined;
    }
    // The seat a harness session's key is recorded on names the harness too (`harness:<name>`), so a session row that
    // cannot be read still leaves the key held to its harness's list.
    const seatHarness = seat.resource.startsWith(HARNESS_SCOPE_PREFIX)
      ? seat.resource.slice(HARNESS_SCOPE_PREFIX.length).trim().toLowerCase() || undefined
      : undefined;
    // A key made for a harness on a machine names it on its row: its holder is the starter, not a harness session.
    const madeFor = seat.harness?.trim().toLowerCase() || undefined;
    let entry: SessionEntry | undefined;
    try {
      entry = deps.entryOf(seat.sessionKey);
    } catch (error) {
      if (!seatHarness && !madeFor) {
        throw error;
      }
      log.warn(`evt=harness-caller-session-unread key=${keyId} error=${String(error)}`);
    }
    const harness = madeFor || entry?.acp?.agent?.trim().toLowerCase() || seatHarness;
    const waiting = harnessWaitOf(seat.sessionKey, entry?.acp);
    const position = {
      ...(entry?.arcTeam ? { arcTeam: entry.arcTeam } : {}),
      ...(entry?.role ? { role: entry.role } : {}),
      ...(entry?.label ? { label: entry.label } : {}),
    };
    return {
      keyId,
      sessionKey: seat.sessionKey,
      ...(harness ? { harness } : {}),
      ...(Object.keys(position).length > 0 ? { position } : {}),
      ...(seat.projectId ? { projectId: seat.projectId } : {}),
      ...(waiting ? { waitingUntil: waiting.until } : {}),
    };
  } catch (error) {
    log.warn(`evt=harness-caller-unresolved key=${keyId} error=${String(error)}`);
    return undefined;
  }
}
