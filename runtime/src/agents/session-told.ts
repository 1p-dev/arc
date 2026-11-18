/**
 * What a session's manager has been told, or the end notice has settled, in
 * this process. Two tellers speak for a coding harness, and neither should
 * repeat the other: the spawn's relay (`agents/acp-spawn-parent-stream.ts`)
 * tells the manager of a turn's failure while it watches the turn, and the
 * manager's end notice (`gateway/session-end-notices.ts`) tells it of a run that
 * died. The heartbeat (`gateway/harness-heartbeat.ts`) is the third, for the
 * failure neither reached. All three mark here and ask here.
 *
 * Two marks. `told`: the manager heard about the session. `settled`: the end
 * notice decided about the session's end, whether it told or skipped for a
 * reason of its own, so nobody decides it again. A notice that could not be
 * written marks neither, and the heartbeat finds it. Two decisions are settled
 * before their line is written, since the line may wait behind the manager's
 * own turn: boot recovery's give-up, and the heartbeat's own.
 *
 * Memory of one process, bounded: a restart empties it, and what it forgets is
 * at worst one line told twice, which the manager's queue dedupes when the keys
 * match. It never decides that a manager is not told at all.
 */

const MAX_SESSIONS = 2_000;

class Stamps {
  private readonly at = new Map<string, number>();

  note(sessionKey: string, at: number): void {
    this.at.delete(sessionKey);
    this.at.set(sessionKey, at);
    if (this.at.size > MAX_SESSIONS) {
      const oldest = this.at.keys().next().value;
      if (oldest !== undefined) {
        this.at.delete(oldest);
      }
    }
  }

  since(sessionKey: string, since: number): boolean {
    const at = this.at.get(sessionKey);
    return at !== undefined && at >= since;
  }

  clear(): void {
    this.at.clear();
  }
}

const told = new Stamps();
const settled = new Stamps();
const closed = new Stamps();

/** The session's manager was told about it now. */
export function noteManagerTold(sessionKey: string, at: number = Date.now()): void {
  told.note(sessionKey, at);
}

/** Was the session's manager told about it at or after `since`? */
export function managerToldSince(sessionKey: string, since: number): boolean {
  return told.since(sessionKey, since);
}

/** The end notice decided about the session's end now: it told, or skipped for a reason of its own. */
export function noteEndSettled(sessionKey: string, at: number = Date.now()): void {
  settled.note(sessionKey, at);
}

/** Did the end notice decide about the session's end at or after `since`? */
export function endSettledSince(sessionKey: string, since: number): boolean {
  return settled.since(sessionKey, since);
}

/**
 * The session's chat was moved to the Trash now (`gateway/session-end-notices.ts`).
 * The Trash stops each chat with the operator's Stop just before it moves it,
 * so a harness's turn cut then reads as the operator's stop until this says
 * it was the Trash's; kept here, as a purge may remove the chat's Trash row
 * before the stop is told.
 */
export function noteSessionClosed(sessionKey: string, at: number = Date.now()): void {
  closed.note(sessionKey, at);
}

/** Was the session's chat moved to the Trash at or after `since`? */
export function sessionClosedSince(sessionKey: string, since: number): boolean {
  return closed.since(sessionKey, since);
}

export function resetSessionToldForTest(): void {
  told.clear();
  settled.clear();
  closed.clear();
}
