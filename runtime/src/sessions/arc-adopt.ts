import type { ArcMovePlan, ArcMoveRow } from "./arc-move.js";
import { decideArcStartTeam } from "./arc-team.js";
import { leadKeyOf, MAX_LINEAGE_DEPTH } from "./session-lineage.js";

/**
 * The operator brings an existing chat into a division (arc: re-organising),
 * through the gateway's `arc.move`. The pure rule; the store module reads the
 * facts and writes the answer through the same writer a move uses.
 *
 * The operator's word is the authority, so there is no position to prove, and
 * the chat must have no manager yet: a chat with one is moved by the manager
 * above it (`teammate action=move`). A chat that runs to a schedule, for an
 * app on the API, for another instance or in a sandbox is not brought in. The
 * chat goes under the session that leads the division, with the division and
 * role a start there would give it.
 */

export type ArcAdoptRefusalStatus =
  | "unknown_session"
  | "has_manager"
  | "not_adoptable"
  | "unknown_division"
  | "ambiguous_division"
  | "cycle"
  | "too_deep"
  | "other_project"
  | "division_id_taken"
  | "label_taken"
  | "division_refused";

export type ArcAdoptRefusal = { ok: false; status: ArcAdoptRefusalStatus; error: string };

export type ArcAdoptFacts = {
  sessionKey: string;
  session: ArcMoveRow | undefined;
  /** Why this chat is not one to bring in, when it is not: scheduled, an API chat, another instance's, sandboxed. */
  closed?: string;
  /** Why the division's lead may not manage the chat: it runs sandboxed or for another instance. */
  underClosed?: string;
  /** The division it joins; left out (an attach), the one its new manager leads, else that manager's own. */
  arcDivision?: string;
  /** The sessions that lead the division; one is the arc's, several mean the id is in more than one arc. */
  leads: string[];
  under: ArcMoveRow | undefined;
  /** Is the division's lead below the chat? Then bringing the chat in would make a loop. */
  leadIsBelow: boolean;
  underDepth: number;
  branchHeight: number;
  sessionProject?: string;
  underProject?: string;
  /** Caller confirmed crossing a project boundary (or missing project); neither session's project changes. */
  allowCrossProject?: boolean;
  /** A division the chat or a session below it leads that another session in the arc leads too. */
  divisionTaken?: string;
  /** The label the chat takes, its position. */
  label?: string;
  /** Another session of its agent holds that label. */
  labelTaken?: boolean;
  role?: string;
};

function refuse(status: ArcAdoptRefusalStatus, error: string): ArcAdoptRefusal {
  return { ok: false, status, error };
}

export function decideArcAdopt(facts: ArcAdoptFacts): { ok: true; plan: ArcMovePlan } | ArcAdoptRefusal {
  const { session, arcDivision } = facts;
  if (!session) {
    return refuse("unknown_session", "No session has that key.");
  }
  const manager = leadKeyOf(session);
  if (manager) {
    return refuse(
      "has_manager",
      `This chat already reports to ${manager}; the manager above it moves it, with teammate action=move.`,
    );
  }
  if (facts.closed) {
    return refuse("not_adoptable", facts.closed);
  }
  if (facts.leads.length === 0 || !facts.under) {
    return refuse(
      "unknown_division",
      `${arcDivision ?? "The division"} has no live manager: no session leads it, or its lead has ended and no other manager in it is running.`,
    );
  }
  if (facts.leads.length > 1) {
    return refuse(
      "ambiguous_division",
      `${arcDivision} has more than one manager to go under (${facts.leads.join(", ")}): its id is led in more than one arc. Name the manager with under.`,
    );
  }
  const [underKey] = facts.leads;
  if (facts.underClosed) {
    return refuse("not_adoptable", facts.underClosed);
  }
  if (underKey === facts.sessionKey || facts.leadIsBelow) {
    return refuse(
      "cycle",
      `${arcDivision ? `${arcDivision} is led` : "Its new manager is"} from inside this chat's own branch, so bringing it in would make a loop.`,
    );
  }
  // Strict unless confirmed/allowed by caller: a chat keeps its own project and crosses only when explicitly allowed.
  if (!facts.allowCrossProject && (!facts.sessionProject || facts.sessionProject !== facts.underProject)) {
    return refuse("other_project", "A chat is brought into a division of its own project only.");
  }
  const depth = facts.underDepth + 1;
  if (depth + facts.branchHeight > MAX_LINEAGE_DEPTH) {
    return refuse("too_deep", `The chat's branch would reach past the ${MAX_LINEAGE_DEPTH} levels an arc holds.`);
  }
  if (facts.divisionTaken) {
    return refuse(
      "division_id_taken",
      `This chat's branch leads ${facts.divisionTaken}, which another session in that arc leads too. Rename one first.`,
    );
  }
  if (facts.label && facts.labelTaken) {
    return refuse("label_taken", `Another session holds the label ${facts.label}.`);
  }
  const placed = decideArcStartTeam({
    ...(arcDivision ? { team: arcDivision } : {}),
    ...((facts.role ?? session.role) ? { role: facts.role ?? session.role } : {}),
    manager: facts.under,
  });
  if (!placed.ok) {
    return refuse("division_refused", placed.message.replace(/ No session was created\.$/, " Nothing was moved."));
  }
  return {
    ok: true,
    plan: {
      sessionKey: facts.sessionKey,
      from: { manager: null, division: session.arcTeam ?? null },
      to: { manager: underKey, division: placed.value.team ?? null },
      ...(placed.value.role ? { role: placed.value.role } : {}),
      depth,
      ...(facts.label ? { label: facts.label } : {}),
    },
  };
}
