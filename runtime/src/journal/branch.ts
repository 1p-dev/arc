import { listSessionsBelow, MAX_SUBTREE_DEPTH } from "../sessions/session-subtree.js";

/**
 * A reader's branch: its own session and every session below it, from arc's
 * one subtree reader (`sessions/session-subtree.ts`). A journal read scoped to
 * the branch keeps the entries those sessions wrote. This is to cut noise, not
 * to guard anything (private-repo/1p/plans/arc/PLAN.md, "The journal"):
 * the listing reads the chat catalogue, and any reader may ask for its whole
 * tree or for everything instead.
 */

/** The most sessions a branch scope names; past it the read says the branch was cut. */
export const JOURNAL_BRANCH_MAX_SESSIONS = 1_000;

export type JournalBranch = { sessionKeys: string[]; truncated: boolean };

export type JournalBranchReader = (sessionKey: string) => JournalBranch;

export const readJournalBranch: JournalBranchReader = (sessionKey) => {
  const subtree = listSessionsBelow({ sessionKey, maxDepth: MAX_SUBTREE_DEPTH, limit: JOURNAL_BRANCH_MAX_SESSIONS });
  return { sessionKeys: [sessionKey, ...subtree.nodes.map((node) => node.key)], truncated: subtree.truncated };
};
