import { sessionIndexGet } from "../chat-catalog/session-index.js";
import { isSessionLabelTaken } from "../config/sessions.js";
import { loadSessionEntry } from "../gateway/session-utils.lookup.js";
import { decideArcAdopt, type ArcAdoptRefusal } from "./arc-adopt.js";
import { readArcBranch, writeArcMove, type ArcMoveDone } from "./arc-move-store.js";
import { findArcTeamLeadInTree, readArcTeamEntryFromStore } from "./arc-team-store.js";
import { readLeadEntryFromStore } from "./session-lineage-stamp.js";
import { resolveLineageChain } from "./session-lineage.js";
import { isSessionAncestor } from "./session-subtree.js";

/**
 * Where the operator's adopting reads and writes (`arc-adopt.ts` holds the
 * rule): the same branch reader and writer a move uses, so an adopted chat and
 * everything below it land as a moved one does. Run it in the move queue.
 */

export type ArcAdoptRequest = {
  sessionKey: string;
  arcDivision?: string;
  /** The sessions that lead the division, found by the caller. */
  leads: string[];
  closed?: string;
  underClosed?: string;
  role?: string;
  label?: string;
  /** Caller confirmed crossing a project boundary (or missing project); neither session's project changes. */
  allowCrossProject?: boolean;
  /** Decide only: nothing is written (an attach's dry run). */
  dryRun?: boolean;
};

export async function adoptArcSession(
  request: ArcAdoptRequest,
): Promise<{ ok: true; done: ArcMoveDone } | ArcAdoptRefusal> {
  const session = readArcTeamEntryFromStore(request.sessionKey) ?? undefined;
  const [underKey] = request.leads;
  const under = underKey ? (readArcTeamEntryFromStore(underKey) ?? undefined) : undefined;
  const aboveUnder = underKey
    ? resolveLineageChain({ sessionKey: underKey, read: readLeadEntryFromStore, trustStamps: false })
    : { rootKey: request.sessionKey, depth: 0, proven: false };
  const branch = session ? readArcBranch(request.sessionKey) : [];
  // A division the chat's branch leads that the arc already has a lead for.
  const ledHere = [...(session?.arcTeamsLed ?? []), ...branch.flatMap((node) => node.divisionsLed)];
  const divisionTaken = underKey
    ? ledHere.find((team) => findArcTeamLeadInTree({ sessionKey: underKey, team }) !== null)
    : undefined;
  const row = loadSessionEntry(request.sessionKey);
  const decided = decideArcAdopt({
    sessionKey: request.sessionKey,
    session,
    ...(request.closed ? { closed: request.closed } : {}),
    ...(request.underClosed ? { underClosed: request.underClosed } : {}),
    ...(request.arcDivision ? { arcDivision: request.arcDivision } : {}),
    leads: request.leads,
    under,
    leadIsBelow: underKey ? isSessionAncestor({ ancestorKey: request.sessionKey, sessionKey: underKey }) : false,
    underDepth: aboveUnder.depth,
    branchHeight: branch.reduce((most, node) => Math.max(most, node.depth), 0),
    sessionProject: sessionIndexGet(request.sessionKey)?.projectId,
    ...(underKey ? { underProject: sessionIndexGet(underKey)?.projectId } : {}),
    ...(request.allowCrossProject ? { allowCrossProject: true } : {}),
    ...(divisionTaken ? { divisionTaken } : {}),
    ...(request.label
      ? { label: request.label, labelTaken: isSessionLabelTaken(row.storePath, request.label, row.canonicalKey) }
      : {}),
    ...(request.role ? { role: request.role } : {}),
  });
  if (!decided.ok) {
    return decided;
  }
  if (!request.dryRun && !(await writeArcMove({ plan: decided.plan, rootKey: aboveUnder.rootKey, branch }))) {
    return { ok: false, status: "has_manager", error: "The chat was given a manager while it was being brought in." };
  }
  return { ok: true, done: { plan: decided.plan, rootKey: aboveUnder.rootKey, below: branch.map((node) => node.key) } };
}
