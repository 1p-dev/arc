import { emitArcChanged } from "../arc-live/events.js";
import { reRootCatalogueBranch } from "../chat-catalog/catalogue-branch.js";
import { sessionIndexGet, sessionIndexSetLineage } from "../chat-catalog/session-index.js";
import { loadConfig } from "../config/config.js";
import { SessionStore } from "../config/sessions.js";
import { resolveGatewaySessionStoreTargets } from "../gateway/session-utils.js";
import { loadSessionEntry } from "../gateway/session-utils.lookup.js";
import { decideArcMove, movedRowPatch, type ArcMoveFacts, type ArcMovePlan, type ArcMoveRefusal } from "./arc-move.js";
import { findArcTeamLeadInTree, readArcTeamEntryFromStore } from "./arc-team-store.js";
import { divisionIdTakenRefusal } from "./arc-team.js";
import { forgetRootSessionKeys } from "./root-session-key.js";
import { readLeadEntryFromStore } from "./session-lineage-stamp.js";
import { isTeamExcludedSessionKey, leadKeyOf, MAX_LINEAGE_DEPTH, resolveLineageChain } from "./session-lineage.js";
import { isSessionAncestor } from "./session-subtree.js";

/**
 * Where a move reads and writes (`arc-move.ts` holds the rule). One queue for
 * every move on this instance, so two moves never decide on the same rows at
 * once: A under B and B under A, sent together, run one after the other, and
 * the second meets the first's write and is refused as a loop.
 */

let queue: Promise<unknown> = Promise.resolve();

/** Run `work` after every move queued before it. */
export function runArcMoveSerially<T>(work: () => Promise<T>): Promise<T> {
  const run = queue.then(work, work);
  queue = run.catch(() => undefined);
  return run;
}

/** What the move needs that the store does not say. */
export type ArcMoveRequest = {
  callerKey: string;
  turnRefusal?: string;
  sessionKey: string;
  underKey: string;
  underClosed?: string;
  arcDivision?: string;
  role?: string;
  /** The session in the caller's arc that leads `arcDivision`, null when none does (`ArcMoveFacts`). */
  divisionLead?: string | null;
  /** Caller confirmed crossing a project boundary (or missing project); neither session's project changes. */
  allowCrossProject?: boolean;
};

export type ArcMoveDone = {
  plan: ArcMovePlan;
  rootKey: string;
  /** The sessions below the moved one, restamped with it. */
  below: string[];
};

/** A session below the moved one, as the store's links place it. */
export type ArcBranchNode = { key: string; parentKey: string; depth: number; divisionsLed: string[] };

/**
 * The branch below a session, read from the session store's own links (the
 * lead index, `SessionStore.findChildren`), level by level: the authority, not
 * the catalogue's projection, so a row the catalogue lacks is still restamped
 * and counted. A scheduled or flow run started from a session is not in its
 * branch. Bounded at the depth an arc holds, and safe against a loop.
 */
export function readArcBranch(sessionKey: string): ArcBranchNode[] {
  const targets = resolveGatewaySessionStoreTargets(loadConfig());
  const nodes: ArcBranchNode[] = [];
  const seen = new Set([sessionKey]);
  let level = [sessionKey];
  for (let depth = 1; depth <= MAX_LINEAGE_DEPTH && level.length > 0; depth += 1) {
    const next: string[] = [];
    for (const parentKey of level) {
      for (const child of SessionStore.findChildren(targets, parentKey)) {
        if (seen.has(child.sessionKey) || isTeamExcludedSessionKey(child.sessionKey)) {
          continue;
        }
        seen.add(child.sessionKey);
        nodes.push({ key: child.sessionKey, parentKey, depth, divisionsLed: child.entry.arcTeamsLed ?? [] });
        next.push(child.sessionKey);
      }
    }
    level = next;
  }
  return nodes;
}

/** Decide a move on the store's rows as they are now, and write it when it stands. Run it in the queue. */
export async function moveArcSession(
  request: ArcMoveRequest,
): Promise<{ ok: true; done: ArcMoveDone; unchanged: boolean } | ArcMoveRefusal> {
  const session = readArcTeamEntryFromStore(request.sessionKey) ?? undefined;
  const under = readArcTeamEntryFromStore(request.underKey) ?? undefined;
  const aboveUnder = resolveLineageChain({
    sessionKey: request.underKey,
    read: readLeadEntryFromStore,
    trustStamps: false,
  });
  const branch = session ? readArcBranch(request.sessionKey) : [];
  const facts: ArcMoveFacts = {
    callerKey: request.callerKey,
    caller: readArcTeamEntryFromStore(request.callerKey) ?? undefined,
    ...(request.turnRefusal ? { turnRefusal: request.turnRefusal } : {}),
    sessionKey: request.sessionKey,
    session,
    underKey: request.underKey,
    under,
    isAbove: (ancestorKey, sessionKey) => isSessionAncestor({ ancestorKey, sessionKey }),
    underDepth: aboveUnder.depth,
    branchHeight: branch.reduce((most, node) => Math.max(most, node.depth), 0),
    sessionProject: sessionIndexGet(request.sessionKey)?.projectId,
    underProject: sessionIndexGet(request.underKey)?.projectId,
    ...(request.allowCrossProject ? { allowCrossProject: true } : {}),
    ...(request.underClosed ? { underClosed: request.underClosed } : {}),
    ...(request.arcDivision ? { arcDivision: request.arcDivision } : {}),
    ...(request.role ? { role: request.role } : {}),
    ...(request.divisionLead !== undefined ? { divisionLead: request.divisionLead } : {}),
  };
  const decided = decideArcMove(facts);
  if (!decided.ok) {
    return decided;
  }
  const { plan } = decided;
  if (decided.unchanged) {
    // Already where the move would put it: nothing to write and nobody to tell.
    return { ok: true, done: { plan, rootKey: aboveUnder.rootKey, below: [] }, unchanged: true };
  }
  if (plan.founds) {
    // The moved session will lead it, so any lead already in the arc is another division with that id.
    const led = findArcTeamLeadInTree({ sessionKey: request.underKey, team: plan.founds });
    if (led) {
      return {
        ok: false,
        status: "division_refused",
        error: `${divisionIdTakenRefusal(plan.founds, led)} Nothing was moved.`,
      };
    }
  }
  const rootKey = aboveUnder.rootKey;
  if (!(await writeArcMove({ plan, rootKey, branch }))) {
    return {
      ok: false,
      status: "conflict",
      error: "The session's place changed while it was being moved. Look at the tree again and move it again.",
    };
  }
  return { ok: true, done: { plan, rootKey, below: branch.map((node) => node.key) }, unchanged: false };
}

/**
 * The writes, each one safe to repeat: the moved row first, since it is the
 * place every authority check reads, and only while it still reports where the
 * move found it (a start, a reset or a repoint is not in the move queue); then
 * the catalogue's projection, the managers' children lists, and the depth and
 * root of each session below it. The patch gate keeps a depth and a root from
 * changing (gateway/sessions-patch.ts), so the move writes them through the
 * store's partial update itself. False when the row had moved meanwhile.
 */
export async function writeArcMove(params: {
  plan: ArcMovePlan;
  rootKey: string;
  branch: ArcBranchNode[];
}): Promise<boolean> {
  const { plan, rootKey, branch } = params;
  const moved = loadSessionEntry(plan.sessionKey);
  const outcome = { written: false };
  await SessionStore.update(moved.storePath, moved.canonicalKey, async (current) => {
    if (leadKeyOf(current) !== plan.from.manager) {
      return null;
    }
    outcome.written = true;
    return movedRowPatch(plan, rootKey);
  });
  if (!outcome.written) {
    return false;
  }
  sessionIndexSetLineage(plan.sessionKey, { leadKey: plan.to.manager, rootKey, depth: plan.depth });
  await moveChildLink({ from: plan.from.manager, to: plan.to.manager, child: plan.sessionKey });
  for (const node of branch) {
    const depth = plan.depth + node.depth;
    const row = loadSessionEntry(node.key);
    await SessionStore.update(row.storePath, row.canonicalKey, async () => ({
      spawnDepth: depth,
      rootSessionKey: rootKey,
    }));
    sessionIndexSetLineage(node.key, { leadKey: node.parentKey, rootKey, depth });
  }
  // The catalogue's own branch too: a row with no sessions.db row is not in the read above (A-1125-11).
  reRootCatalogueBranch({ sessionKey: plan.sessionKey, rootKey, depth: plan.depth });
  forgetRootSessionKeys();
  // A page showing the arc live moves the session, and the branch with it (`arc-live/events.ts`).
  const divisionIds = [plan.from.division, plan.to.division, plan.founds, ...(plan.teamsLed ?? [])].filter(
    (id): id is string => Boolean(id),
  );
  emitArcChanged({
    what: "division",
    sessionKey: plan.sessionKey,
    divisionIds: [...new Set(divisionIds)],
    reason: "moved",
  });
  return true;
}

/** The managers' forward lists of the sessions below them (`childSessionKeys`) follow the move. */
async function moveChildLink(params: { from: string | null; to: string; child: string }): Promise<void> {
  if (params.from && params.from !== params.to) {
    await dropChildLink(params.from, params.child);
  }
  const next = loadSessionEntry(params.to);
  await SessionStore.update(next.storePath, next.canonicalKey, async (entry) =>
    entry.childSessionKeys?.includes(params.child)
      ? null
      : { childSessionKeys: [...(entry.childSessionKeys ?? []), params.child] },
  );
}

/** Take a session off its old manager's forward list (`childSessionKeys`), when it is there. */
export async function dropChildLink(managerKey: string, child: string): Promise<void> {
  const old = loadSessionEntry(managerKey);
  await SessionStore.update(old.storePath, old.canonicalKey, async (entry) =>
    entry.childSessionKeys?.includes(child)
      ? { childSessionKeys: entry.childSessionKeys.filter((key) => key !== child) }
      : null,
  );
}
