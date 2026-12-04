import type { SessionEntry } from "../config/sessions/types.js";
import { decideArcStartTeam, type ArcTeamFields } from "./arc-team.js";
import { leadKeyOf, MAX_LINEAGE_DEPTH } from "./session-lineage.js";
import { isManagerRole } from "./session-role.js";

/**
 * Moving a running session to another manager (arc: re-organising,
 * private-repo/1p/plans/arc/sections/02-the-tree.md). The pure rule: who may
 * move whom, and where the session lands. The store module
 * (`arc-move-store.ts`) reads the facts, asks this, and writes the answer.
 *
 * A session's place is one stored field, `reportsTo`, read by `leadKeyOf`, so
 * a move is one write on one row; the depth and root below it follow, and
 * nothing else about the session changes: its task, pins, todos, timers and
 * locks stay. `spawnedBy` keeps who started it.
 *
 * Authority is position, proven by the stored links and nothing else: the
 * caller must be strictly above the session, and the new manager must be the
 * caller or below it, so the move stays inside the caller's own branch. The
 * caller must be a manager, or the top chat that has nothing above it, on a
 * turn from inside this installation with the reach that sees below
 * (`agents/tools/inside-turn.ts`). The operator's own adopting of a chat that
 * has no manager is the gateway's `arc.move`, not this.
 */

/** Why a move was refused, as the tool reports it. */
export type ArcMoveRefusalStatus =
  | "forbidden"
  | "not_manager"
  | "not_below"
  | "target_not_below"
  | "cycle"
  | "too_deep"
  | "other_project"
  | "unknown_session"
  | "division_refused"
  | "conflict";

export type ArcMoveRefusal = { ok: false; status: ArcMoveRefusalStatus; error: string };

export type ArcMoveRow = Pick<
  ArcTeamFields,
  "reportsTo" | "spawnedBy" | "parentSessionKey" | "label" | "arcTeam" | "role" | "arcTeamsLed"
>;

/** The facts a move is decided on, read by the caller under the move queue. */
export type ArcMoveFacts = {
  callerKey: string;
  caller: ArcMoveRow | undefined;
  /** Why the caller's turn may not move anything, when it may not (`readInsideTurnRefusal`). */
  turnRefusal?: string;
  sessionKey: string;
  session: ArcMoveRow | undefined;
  underKey: string;
  under: ArcMoveRow | undefined;
  /** Is `ancestorKey` strictly above `sessionKey` by the stored links? */
  isAbove: (ancestorKey: string, sessionKey: string) => boolean;
  /** Levels from the top of the tree to the new manager, by the stored links. */
  underDepth: number;
  /** The most levels below the session, so the whole branch fits after the move. */
  branchHeight: number;
  /** The project each sits in, when the catalogue knows it. */
  sessionProject?: string;
  underProject?: string;
  /** Caller confirmed crossing a project boundary (or missing project); neither session's project changes. */
  allowCrossProject?: boolean;
  /** A sandboxed session or a chat another instance opened, which manages nothing of the operator's. */
  underClosed?: string;
  /** The division and role the move names. */
  arcDivision?: string;
  role?: string;
  /**
   * The session in the caller's arc that leads `arcDivision`: null when none
   * does, undefined when it was not looked up.
   */
  divisionLead?: string | null;
};

/** Where the session goes, as the store module writes it. */
export type ArcMovePlan = {
  sessionKey: string;
  from: { manager: string | null; division: string | null };
  to: { manager: string; division: string | null };
  role?: string;
  /** The session's depth after the move; the branch below it follows. */
  depth: number;
  /** A division this move founds; the moved session leads it (`teamsLed`). */
  founds?: string;
  teamsLed?: string[];
  /** The label it takes, its position, when one is given (the operator's adopting). */
  label?: string;
};

function refuse(status: ArcMoveRefusalStatus, error: string): ArcMoveRefusal {
  return { ok: false, status, error };
}

function nameOf(key: string, row: ArcMoveRow | undefined): string {
  const label = row?.label?.trim();
  return label ? `"${label}"` : key;
}

/**
 * A move that leaves the session where it is: the same manager, division and
 * role. It writes nothing and tells nobody.
 */
function staysPut(plan: ArcMovePlan, session: ArcMoveRow): boolean {
  return (
    !plan.founds &&
    plan.from.manager === plan.to.manager &&
    plan.from.division === plan.to.division &&
    (plan.role ?? null) === (session.role ?? null)
  );
}

export function decideArcMove(
  facts: ArcMoveFacts,
): { ok: true; plan: ArcMovePlan; unchanged: boolean } | ArcMoveRefusal {
  const decided = decidePlace(facts);
  if (!decided.ok) {
    return decided;
  }
  return { ...decided, unchanged: facts.session ? staysPut(decided.plan, facts.session) : false };
}

function decidePlace(facts: ArcMoveFacts): { ok: true; plan: ArcMovePlan } | ArcMoveRefusal {
  const { callerKey, caller, sessionKey, session, underKey, under } = facts;
  if (facts.turnRefusal) {
    return refuse("forbidden", facts.turnRefusal);
  }
  if (!session) {
    return refuse("unknown_session", `No session ${sessionKey} is here to move.`);
  }
  if (!under) {
    return refuse("unknown_session", `No session ${underKey} is here to move it under.`);
  }
  if (!isManagerRole(caller?.role) && leadKeyOf(caller) !== null) {
    return refuse("not_manager", "Only a manager, or the top chat of the arc, moves a session. Ask your manager.");
  }
  if (!facts.isAbove(callerKey, sessionKey)) {
    // By key only: a label is the row's own, and the caller may not be shown it.
    return refuse("not_below", `${sessionKey} is not below you, so you cannot move it.`);
  }
  if (underKey !== callerKey && !facts.isAbove(callerKey, underKey)) {
    return refuse(
      "target_not_below",
      `${underKey} is neither you nor below you: a session moves only within your own branch.`,
    );
  }
  if (underKey === sessionKey || facts.isAbove(sessionKey, underKey)) {
    return refuse(
      "cycle",
      `${nameOf(underKey, under)} is ${underKey === sessionKey ? "the session itself" : "below the session"}, so the move would make a loop.`,
    );
  }
  if (facts.underClosed) {
    return refuse("forbidden", facts.underClosed);
  }
  // Fails closed unless explicitly confirmed/allowed by caller (`allowCrossProject`): neither session's project changes,
  // and `answersSender` keeps enforcing project rules on replies.
  if (
    !facts.allowCrossProject &&
    (!facts.sessionProject || !facts.underProject || facts.sessionProject !== facts.underProject)
  ) {
    return refuse(
      "other_project",
      facts.sessionProject && facts.underProject
        ? "A session moves only within its own project."
        : "A session moves only within its own project, and one of these has no project on record yet.",
    );
  }
  const depth = facts.underDepth + 1;
  if (depth + facts.branchHeight > MAX_LINEAGE_DEPTH) {
    return refuse(
      "too_deep",
      `The branch would reach ${depth + facts.branchHeight} levels below the top, past the ${MAX_LINEAGE_DEPTH} an arc holds. Move it higher up, or flatten the branch first.`,
    );
  }
  const from = { manager: leadKeyOf(session), division: session.arcTeam ?? null };
  // A division's manager stays its manager, in its own division: only who it
  // reports to changes, and the division comes along with it.
  if (session.arcTeamsLed?.length) {
    if (facts.arcDivision && facts.arcDivision !== session.arcTeam) {
      return refuse(
        "division_refused",
        `${nameOf(sessionKey, session)} leads ${session.arcTeamsLed.join(", ")} and keeps its own division when it moves. Leave arcDivision out.`,
      );
    }
    if (facts.role && !isManagerRole(facts.role)) {
      return refuse("division_refused", `${nameOf(sessionKey, session)} leads a division, so it stays a manager.`);
    }
    // As a start of a manager is: only under a manager or the top chat.
    if (!isManagerRole(under.role) && leadKeyOf(under) !== null) {
      return refuse(
        "division_refused",
        `A division's manager reports to a manager or the top chat, and ${underKey} is ${under.role ? `a ${under.role}` : "neither"}.`,
      );
    }
    const role = facts.role ?? session.role;
    return {
      ok: true,
      plan: { sessionKey, from, to: { manager: underKey, division: from.division }, ...(role ? { role } : {}), depth },
    };
  }
  // A division the arc has is joined under its manager, or under a manager in
  // it; the tool puts the session under its manager when no manager is named.
  // A manager is added to it from above instead: moved under a manager above
  // the division's lead, it becomes one more manager of the division and
  // reports to that main manager (`decideArcStartTeam`, `reaches`).
  // Skills run B: a move naming the writers' own division was refused as
  // founding "a new division".
  const { arcDivision, divisionLead } = facts;
  const addsManagerFromAbove =
    Boolean(arcDivision) &&
    typeof divisionLead === "string" &&
    isManagerRole(facts.role ?? session.role) &&
    facts.isAbove(underKey, divisionLead) &&
    // Not a session that is above the lead itself: it cannot be one of the division's managers.
    !facts.isAbove(sessionKey, divisionLead);
  if (
    arcDivision &&
    divisionLead &&
    divisionLead !== underKey &&
    under.arcTeam !== arcDivision &&
    !addsManagerFromAbove
  ) {
    // Its manager is where it can go, if that manager is in the caller's own branch.
    const reachable = divisionLead === callerKey || facts.isAbove(callerKey, divisionLead);
    // Left out, a manager goes under the caller as one of the division's managers, and a worker under its lead.
    const asManager = isManagerRole(facts.role ?? session.role);
    const join = reachable
      ? asManager
        ? `Leave under out to add ${nameOf(sessionKey, session)} as a manager of ${arcDivision} under you, or leave`
        : `Leave under out to move ${nameOf(sessionKey, session)} into ${arcDivision} under its manager, or leave`
      : `It is not below you, so only a manager above it can move a session into ${arcDivision}. Leave`;
    return refuse(
      "division_refused",
      `${arcDivision} is led by ${divisionLead}, and ${nameOf(underKey, under)} is not in it. ${join} arcDivision out to move it under ${nameOf(underKey, under)}. Nothing was moved.`,
    );
  }
  // Any other session's division and role follow the start rules, as if it
  // were started under its new manager now: a named division, else the one
  // that manager leads, else its own. A new id founds a division that the
  // moved session leads, as its manager; founding only under a manager or the
  // top chat.
  const placed = decideArcStartTeam({
    ...(arcDivision ? { team: arcDivision } : {}),
    ...((facts.role ?? session.role) ? { role: facts.role ?? session.role } : {}),
    manager: under,
    ...(divisionLead !== undefined ? { leadOf: () => divisionLead } : {}),
    reaches: (lead) => facts.isAbove(underKey, lead),
  });
  if (!placed.ok) {
    return refuse("division_refused", placed.message.replace(/ No session was created\.$/, " Nothing was moved."));
  }
  return {
    ok: true,
    plan: {
      sessionKey,
      from,
      to: { manager: underKey, division: placed.value.team ?? null },
      ...(placed.value.role ? { role: placed.value.role } : {}),
      depth,
      ...(placed.value.founds && placed.value.team ? { founds: placed.value.team, teamsLed: [placed.value.team] } : {}),
    },
  };
}

/** The fields the move writes on the moved row, for its partial update. */
export function movedRowPatch(plan: ArcMovePlan, rootKey: string): Partial<SessionEntry> {
  return {
    reportsTo: plan.to.manager,
    arcTeam: plan.to.division ?? undefined,
    role: plan.role,
    spawnDepth: plan.depth,
    rootSessionKey: rootKey,
    ...(plan.teamsLed ? { arcTeamsLed: plan.teamsLed } : {}),
    ...(plan.label ? { label: plan.label } : {}),
  };
}
