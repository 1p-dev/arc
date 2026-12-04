import { emitArcChanged } from "../arc-live/events.js";
import { reRootCatalogueBranch } from "../chat-catalog/catalogue-branch.js";
import { sessionIndexGet, sessionIndexSetLineage } from "../chat-catalog/session-index.js";
import { SessionStore } from "../config/sessions.js";
import { loadSessionEntry } from "../gateway/session-utils.lookup.js";
import { closedManager, notAdoptable } from "./arc-adopt-closed.js";
import { adoptArcSession } from "./arc-adopt-store.js";
import type { ArcAdoptRefusal } from "./arc-adopt.js";
import { dropChildLink, readArcBranch, type ArcBranchNode, type ArcMoveDone } from "./arc-move-store.js";
import { decideArcAttachAuthority, decideArcDetach, type ArcDetachPlan, type ArcPlaceRefusal } from "./arc-place.js";
import { readArcTeamEntryFromStore } from "./arc-team-store.js";
import { turnIsInside } from "./message-origin.js";
import { forgetRootSessionKeys } from "./root-session-key.js";
import { isA2aSessionKeyShape } from "./session-key-utils.js";
import { leadKeyOf, TOP_LEVEL_MARKER } from "./session-lineage.js";
import { originOfSessionRow } from "./session-origin.js";
import { isSessionAncestor } from "./session-subtree.js";

/**
 * Where a detach and an attach read and write (`arc-place.ts` holds the rules).
 * Run each in the move queue (`runArcMoveSerially`), so a place never decides on
 * rows a move is changing.
 */

const isAbove = (ancestorKey: string, sessionKey: string) => isSessionAncestor({ ancestorKey, sessionKey });

export type ArcDetachRequest = {
  callerKey: string;
  turnRefusal?: string;
  sessionKey: string;
  /** Does this session run now: a turn going or queued, a spawned run, a harness turn. */
  isRunning: (sessionKey: string) => boolean;
  /** May this session pass an inside origin on now (the inside rule, `insideSessionPassesOn`)? */
  passesInsideOn: (sessionKey: string) => boolean;
  /** Decide only: nothing is written. */
  dryRun?: boolean;
};

export type ArcDetachDone = { plan: ArcDetachPlan; below: string[] };

export async function detachArcSession(
  request: ArcDetachRequest,
): Promise<{ ok: true; done: ArcDetachDone } | ArcPlaceRefusal> {
  const session = readArcTeamEntryFromStore(request.sessionKey) ?? undefined;
  const branch = session ? readArcBranch(request.sessionKey) : [];
  const decided = decideArcDetach({
    callerKey: request.callerKey,
    caller: readArcTeamEntryFromStore(request.callerKey) ?? undefined,
    ...(request.turnRefusal ? { turnRefusal: request.turnRefusal } : {}),
    sessionKey: request.sessionKey,
    session,
    isAbove,
    running: [request.sessionKey, ...branch.map((node) => node.key)].filter((key) => request.isRunning(key)),
    inTrash: Boolean(sessionIndexGet(request.sessionKey)?.deletedAt),
    outsideBranch: !request.passesInsideOn(request.sessionKey),
    ...(isA2aSessionKeyShape(request.sessionKey)
      ? { closed: "A chat another instance opened stays where it is: it is not made a chat of your own." }
      : {}),
  });
  if (!decided.ok) {
    return decided;
  }
  const done = { plan: decided.plan, below: branch.map((node) => node.key) };
  if (request.dryRun) {
    return { ok: true, done };
  }
  if (!(await writeArcDetach({ plan: decided.plan, branch }))) {
    return {
      ok: false,
      status: "conflict",
      error: "The session's place changed while it was being detached. Look at the tree again and detach it again.",
    };
  }
  return { ok: true, done };
}

/**
 * The writes, each safe to repeat: the detached row first, and only while it
 * still reports where the detach found it; then the catalogue's projection, the
 * old manager's children list, and the depth and root of each session below.
 * Each child keeps its own lead. False when the row had moved meanwhile.
 */
export async function writeArcDetach(params: { plan: ArcDetachPlan; branch: ArcBranchNode[] }): Promise<boolean> {
  const { plan, branch } = params;
  const rootKey = plan.sessionKey;
  const row = loadSessionEntry(plan.sessionKey);
  const outcome = { written: false };
  await SessionStore.update(row.storePath, row.canonicalKey, async (current) => {
    if (leadKeyOf(current) !== plan.from.manager) {
      return null;
    }
    outcome.written = true;
    return { reportsTo: TOP_LEVEL_MARKER, spawnDepth: 0, rootSessionKey: rootKey };
  });
  if (!outcome.written) {
    return false;
  }
  sessionIndexSetLineage(plan.sessionKey, { leadKey: null, rootKey, depth: 0 });
  await dropChildLink(plan.from.manager, plan.sessionKey);
  for (const node of branch) {
    const below = loadSessionEntry(node.key);
    await SessionStore.update(below.storePath, below.canonicalKey, async () => ({
      spawnDepth: node.depth,
      rootSessionKey: rootKey,
    }));
    sessionIndexSetLineage(node.key, { leadKey: node.parentKey, rootKey, depth: node.depth });
  }
  // The catalogue's own branch too: a row with no sessions.db row is not in the read above (A-1125-11).
  reRootCatalogueBranch({ sessionKey: plan.sessionKey, rootKey, depth: 0 });
  forgetRootSessionKeys();
  emitArcChanged({
    what: "division",
    sessionKey: plan.sessionKey,
    divisionIds: plan.from.division ? [plan.from.division] : [],
    reason: "moved",
  });
  return true;
}

export type ArcAttachRequest = {
  callerKey: string;
  turnRefusal?: string;
  sessionKey: string;
  underKey: string;
  arcDivision?: string;
  role?: string;
  /** May this session pass an inside origin on now (the inside rule, `insideSessionPassesOn`)? */
  passesInsideOn?: (sessionKey: string) => boolean;
  /** Caller confirmed crossing a project boundary (or missing project); neither session's project changes. */
  allowCrossProject?: boolean;
  /** The undo of a detach made by the caller or below it. */
  undoOfOwnDetach?: boolean;
  dryRun?: boolean;
};

/** Attach a top-level chat under a lead in the caller's branch, through the adopting writer. */
export async function attachArcSession(
  request: ArcAttachRequest,
): Promise<{ ok: true; done: ArcMoveDone } | ArcPlaceRefusal | ArcAdoptRefusal> {
  const session = loadSessionEntry(request.sessionKey).entry;
  // The origin the session was started with, which no place changes (`sessions/session-origin.ts`).
  const origin = originOfSessionRow(request.sessionKey, session);
  const outsideOrigin = origin !== undefined && !turnIsInside({ origin, passedOn: false });
  const outsideSession =
    session !== undefined && request.passesInsideOn !== undefined && !request.passesInsideOn(request.sessionKey);
  const refused = decideArcAttachAuthority({
    callerKey: request.callerKey,
    caller: loadSessionEntry(request.callerKey).entry,
    session,
    inTrash: Boolean(sessionIndexGet(request.sessionKey)?.deletedAt),
    // A recorded outside origin or an outside/channel/contact/hosted session stays out of an arc (#208).
    outside: outsideOrigin || outsideSession,
    ...(request.turnRefusal ? { turnRefusal: request.turnRefusal } : {}),
    sessionKey: request.sessionKey,
    underKey: request.underKey,
    isAbove,
    ...(request.undoOfOwnDetach ? { undoOfOwnDetach: true } : {}),
  });
  if (refused) {
    return refused;
  }
  const closed = notAdoptable(request.sessionKey);
  const underClosed = closedManager(request.underKey);
  return await adoptArcSession({
    sessionKey: request.sessionKey,
    leads: [request.underKey],
    ...(request.arcDivision ? { arcDivision: request.arcDivision } : {}),
    ...(closed ? { closed } : {}),
    ...(underClosed ? { underClosed } : {}),
    ...(request.role ? { role: request.role } : {}),
    ...(request.allowCrossProject ? { allowCrossProject: true } : {}),
    ...(request.dryRun ? { dryRun: true } : {}),
  });
}
