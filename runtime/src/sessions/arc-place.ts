import type { SessionEntry } from "../config/sessions/types.js";
import type { ArcMoveRow } from "./arc-move.js";
import { isMadeByAgentWork, leadKeyOf } from "./session-lineage.js";
import { isManagerRole } from "./session-role.js";

/**
 * Placing a session at the top, or a top-level chat under a lead (arc:
 * re-organising, `teammate action=place`). The pure rules; `arc-place-store.ts`
 * reads the facts and writes the answer.
 *
 * **Detach** takes a session, with everything below it, out of its lead's tree:
 * it becomes a top-level chat of its own, its place the detached mark
 * (`TOP_LEVEL_MARKER`), its root itself and its depth 0. Its children stay
 * under it, and nothing else about it or them changes: transcript, task, record,
 * division and role stay, and it is still listed and found. Authority is a
 * move's: a manager, or the top chat, on a turn from inside, strictly above the
 * session by the stored links. A session that runs, or has a session below it
 * that runs, stays where it is: a running branch cut off from the chain above it
 * could no longer be stopped from there.
 *
 * **Attach** puts a top-level chat under a lead in the caller's own branch. Only
 * the top chat of an arc the operator approved does it (`arcApprovedAt`, set
 * only by `arc.approve` from the operator's own connection), since a top-level
 * chat is below nobody and any chat the operator opens has no lead; only a
 * session an agent's work made (detached, or started by an agent), never a chat
 * the operator opened or a channel's chat; never an arc's top chat; and only for
 * a chat of its own project: the operator's own
 * `arc.move` is the other door. The placing itself is the operator's adopting
 * (`arc-adopt.ts`), so an attached chat lands as an adopted one does.
 */

export type ArcPlaceRefusalStatus =
  | "forbidden"
  | "not_manager"
  | "not_top_chat"
  | "not_below"
  | "target_not_below"
  | "unknown_session"
  | "running"
  | "in_trash"
  | "outside_branch"
  | "not_placeable"
  | "conflict";

export type ArcPlaceRefusal = { ok: false; status: ArcPlaceRefusalStatus; error: string };

/** Where a detached session was, which is what its undo puts back. */
export type ArcPlaceFrom = { manager: string; division: string | null; role: string | null };

export type ArcDetachPlan = { sessionKey: string; from: ArcPlaceFrom };

export type ArcDetachFacts = {
  callerKey: string;
  caller: ArcMoveRow | undefined;
  /** Why the caller's turn may not place anything, when it may not (`readInsideTurnRefusal`). */
  turnRefusal?: string;
  sessionKey: string;
  session: ArcMoveRow | undefined;
  /** Is `ancestorKey` strictly above `sessionKey` by the stored links? */
  isAbove: (ancestorKey: string, sessionKey: string) => boolean;
  /** The session itself and those below it that run now, or whose result is still on its way up, by key. */
  running: string[];
  /** The session is in the Trash: detached, its restore would no longer find the parent it records. */
  inTrash?: boolean;
  /**
   * The session may not pass an inside origin on now (the inside rule, `insideSessionPassesOn`): it is, or descends
   * from, a group, a contact's or a hosted chat. Detached, it would be its own root, and the rule would no longer see
   * the chat it came from, so it keeps its place.
   */
  outsideBranch?: boolean;
  /** Why this session is not one to detach: another instance's chat. */
  closed?: string;
};

function refuse(status: ArcPlaceRefusalStatus, error: string): ArcPlaceRefusal {
  return { ok: false, status, error };
}

/** The caller may place sessions: a manager, or the top chat that has nothing above it. */
function callerRefusal(caller: ArcMoveRow | undefined, turnRefusal: string | undefined): ArcPlaceRefusal | undefined {
  if (turnRefusal) {
    return refuse("forbidden", turnRefusal);
  }
  if (!isManagerRole(caller?.role) && leadKeyOf(caller) !== null) {
    return refuse("not_manager", "Only a manager, or the top chat of the arc, places a session. Ask your manager.");
  }
  return undefined;
}

export function decideArcDetach(facts: ArcDetachFacts): { ok: true; plan: ArcDetachPlan } | ArcPlaceRefusal {
  const { sessionKey, session } = facts;
  const refused = callerRefusal(facts.caller, facts.turnRefusal);
  if (refused) {
    return refused;
  }
  // Below the caller first, so a key the caller has no reach over says nothing of whether it exists or where it is.
  const manager = leadKeyOf(session);
  if (
    !session ||
    manager === null ||
    facts.sessionKey === facts.callerKey ||
    !facts.isAbove(facts.callerKey, sessionKey)
  ) {
    // By key only: a label is the row's own, and the caller may not be shown it.
    return refuse("not_below", `${sessionKey} is not below you, so you cannot detach it.`);
  }
  if (facts.outsideBranch) {
    return refuse(
      "outside_branch",
      `${sessionKey} descends from a group, a contact's or a hosted chat, and stays under it: detached, it would lose what keeps it outside.`,
    );
  }
  if (facts.inTrash) {
    return refuse("in_trash", `${sessionKey} is in the Trash: restore it first, or leave it there.`);
  }
  if (facts.closed) {
    return refuse("not_placeable", facts.closed);
  }
  if (facts.running.length > 0) {
    const what = facts.running.includes(sessionKey)
      ? "it is running, or its result is still on its way to its manager"
      : `a session below it is running (${facts.running.join(", ")})`;
    return refuse(
      "running",
      `${sessionKey} was not detached: ${what}. Only a finished branch is detached; stop it or let it finish first.`,
    );
  }
  return {
    ok: true,
    plan: {
      sessionKey,
      from: { manager, division: session.arcTeam ?? null, role: session.role ?? null },
    },
  };
}

/** What attaching reads of a row beyond a move's: whether it is the top of an arc the operator approved. */
export type ArcAttachRow = ArcMoveRow & Pick<SessionEntry, "arcApprovedAt">;

export type ArcAttachFacts = {
  callerKey: string;
  caller: ArcAttachRow | undefined;
  session: ArcAttachRow | undefined;
  turnRefusal?: string;
  sessionKey: string;
  underKey: string;
  /** Is `ancestorKey` strictly above `sessionKey` by the stored links? */
  isAbove: (ancestorKey: string, sessionKey: string) => boolean;
  /** The session's recorded origin is outside (a contact's, another instance's): its work is not the operator's. */
  outside?: boolean;
  /** The undo of a detach the caller, or a session below it, made: its own word, so not only the top chat. */
  undoOfOwnDetach?: boolean;
};

/**
 * Who may attach a top-level chat, and under whom; the adopting rule
 * (`decideArcAdopt`) then decides the rest: that the chat has no lead, its
 * kind, its project, loops, depth and division.
 */
export function decideArcAttachAuthority(facts: ArcAttachFacts): ArcPlaceRefusal | undefined {
  const refused = callerRefusal(facts.caller, facts.turnRefusal);
  if (refused) {
    return refused;
  }
  if (!facts.caller) {
    return refuse("forbidden", "place is called from a session the store holds.");
  }
  const topOfApprovedArc = leadKeyOf(facts.caller) === null && typeof facts.caller.arcApprovedAt === "number";
  if (!facts.undoOfOwnDetach && !topOfApprovedArc) {
    return refuse(
      "not_top_chat",
      "Only the top chat of an arc the operator approved attaches a top-level chat, since a top-level chat is below nobody. Ask the top chat, or the operator (arc.move).",
    );
  }
  if (typeof facts.session?.arcApprovedAt === "number") {
    return refuse("not_placeable", `${facts.sessionKey} is the top chat of an arc, and is not put under another.`);
  }
  // Only a session an agent's work made: one detached from a tree, or one an agent started. A chat the operator
  // opened (dashboard or harness) or a channel's chat (a direct chat, a group, a contact's) is the operator's to
  // move, with arc.move (Mai's ruling on #245's second look, 25 Nov 2026).
  if (facts.session && !isMadeByAgentWork(facts.session)) {
    return refuse(
      "not_placeable",
      `${facts.sessionKey} is a chat the operator opened or a channel's chat, not one an agent's work made: only the operator brings it into an arc (arc.move).`,
    );
  }
  // An undo puts a session back where it was, outside origin or not.
  if (facts.outside && !facts.undoOfOwnDetach) {
    return refuse(
      "not_placeable",
      `${facts.sessionKey} was started by a turn from outside, so it does not join an arc.`,
    );
  }
  if (facts.underKey !== facts.callerKey && !facts.isAbove(facts.callerKey, facts.underKey)) {
    return refuse(
      "target_not_below",
      `${facts.underKey} is neither you nor below you: a chat is attached only within your own branch.`,
    );
  }
  return undefined;
}
