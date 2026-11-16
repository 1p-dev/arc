/**
 * The operator's go-ahead for an arc (Frank, 2026-11-14: jobs and directives
 * the operator wrote count as being told, "yes, but still we want to create
 * whole organisations (arcs) that have the operator's 'go ahead' - so dont
 * over do this").
 *
 * One recorded fact on the arc, nothing per file: `arcApprovedAt` on the arc's
 * top session (the main chat that leads it), written only by `arc.approve`
 * from an operator connection (`arc-approval-rpc.ts`). The sessions working
 * inside that arc may then count the brief and directives pinned to them as
 * the operator's instruction when they choose a model outside routing
 * (agents/agent-model-choice.ts). The arc a session works in is the journal's
 * (`journal/identity.ts`): the top of its tree, when it is in a team; and it
 * is in that arc only when the stored links prove it below the top, stamps
 * not trusted. The top session itself is not inside: its own words come from
 * the operator directly.
 */

import { loadConfig } from "../config/config.js";
import { resolveStorePath, SessionStore } from "../config/sessions.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { loadSessionEntry } from "../gateway/session-utils.lookup.js";
import { identifyJournalSession } from "../journal/identity.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { isSessionAncestor } from "./session-subtree.js";

/** The arc a session works in, when the operator approved it. */
export type ApprovedArc = { arcKey: string; approvedAt: number };

export type ApprovedArcDeps = {
  /** The arc the session works in and its own key, or null when it is in none. */
  arcOf: (sessionKey: string) => { sessionKey: string; arc: string | null } | null;
  readEntry: (sessionKey: string) => Pick<SessionEntry, "arcApprovedAt"> | undefined;
  isBelow: (params: { ancestorKey: string; sessionKey: string }) => boolean;
};

const defaultDeps: ApprovedArcDeps = {
  arcOf: identifyJournalSession,
  readEntry: (sessionKey) => loadSessionEntry(sessionKey).entry,
  isBelow: isSessionAncestor,
};

/**
 * The approved arc this session works inside, or null: in no arc, the arc's
 * top session itself, an arc the operator has not approved, or one the stored
 * links do not prove it below. Fails closed on a store that cannot be read.
 */
export function approvedArcOf(sessionKey: string, deps: ApprovedArcDeps = defaultDeps): ApprovedArc | null {
  try {
    const place = deps.arcOf(sessionKey);
    const arcKey = place?.arc;
    if (!place || !arcKey || arcKey === place.sessionKey) {
      return null;
    }
    const approvedAt = deps.readEntry(arcKey)?.arcApprovedAt;
    if (typeof approvedAt !== "number" || !deps.isBelow({ ancestorKey: arcKey, sessionKey: place.sessionKey })) {
      return null;
    }
    return { arcKey, approvedAt };
  } catch {
    return null;
  }
}

/**
 * Record the operator's go-ahead on an arc's top session, or withdraw it.
 * The caller has checked who is asking; this only writes. Null when the
 * store has no such session; else whether anything changed and the time it
 * now records. Approving again keeps the first time.
 */
export async function writeArcApproval(params: {
  sessionKey: string;
  approved: boolean;
  now: number;
}): Promise<{ changed: boolean; arcApprovedAt?: number } | null> {
  const storePath = resolveStorePath(loadConfig().session?.store, {
    agentId: parseAgentSessionKey(params.sessionKey)?.agentId,
  });
  let changed = false;
  const written = await SessionStore.update(storePath, params.sessionKey, async (entry) => {
    const already = entry.arcApprovedAt !== undefined;
    changed = params.approved !== already;
    if (!changed) {
      return null;
    }
    return { arcApprovedAt: params.approved ? params.now : undefined };
  });
  if (!written) {
    return null;
  }
  return { changed, ...(written.arcApprovedAt !== undefined ? { arcApprovedAt: written.arcApprovedAt } : {}) };
}
