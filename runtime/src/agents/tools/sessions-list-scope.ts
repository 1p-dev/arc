import { listSessionsProvenBelow, MAX_SUBTREE_DEPTH, type SessionSubtree } from "../../sessions/session-subtree.js";
import type { SessionToolsVisibility } from "./sessions-access.js";

/**
 * What `sessions_list` lists: the caller's own tree by default, or, on
 * request, every session the caller may see.
 *
 * A manager checking its own work has no use for the rest of the instance,
 * and listing it cost one management chat about 17,000 tokens for 15
 * sessions, most of them other agents' (Arc protocol test 2, 2026-11-16).
 *
 * The tree is the sessions below the caller at every depth, read through the
 * subtree helper (`sessions/session-subtree.ts`): the catalogue lists the
 * branch and the stored links prove each row below, through the one reader of
 * who is above a session (`leadKeyOf`), so a session moved to another manager
 * is listed under its new one. Neither scope widens what a caller may see:
 * both go through the same visibility guard as before, and `instance` is
 * today's listing unchanged.
 */

export const SESSIONS_LIST_SCOPES = ["tree", "instance"] as const;

export type SessionsListScope = (typeof SESSIONS_LIST_SCOPES)[number];

/**
 * The most sessions of a tree one call reads. A larger tree is listed from
 * its nearest levels, and the result says it was cut.
 */
export const SESSIONS_LIST_TREE_MAX_SESSIONS = 500;

export function readSessionsListScope(value: unknown): SessionsListScope {
  return value === "instance" ? "instance" : "tree";
}

/**
 * Whether a caller may list beyond its own tree: when its visibility reaches
 * past it, to its agent's sessions or to every agent's. A sandboxed caller is
 * clamped to its tree (`resolveEffectiveSessionToolsVisibility`), so it has
 * no instance view to ask for.
 */
export function hasInstanceReach(visibility: SessionToolsVisibility): boolean {
  return visibility === "all" || visibility === "agent";
}

export function instanceScopeRefusal(visibility: SessionToolsVisibility): string {
  const reach =
    visibility === "self"
      ? "it may see only itself, so it has nothing to list"
      : "it may list its own tree: leave scope out to list it";
  return (
    `Session list: scope "instance" is not available here. This session's visibility is "${visibility}" ` +
    `(a sandboxed agent, or tools.sessions.visibility), so ${reach}.`
  );
}

/** Reads the sessions below a session; the store-backed one in production. */
export type SessionTreeReader = (sessionKey: string) => SessionSubtree;

export const readOwnSessionTree: SessionTreeReader = (sessionKey) =>
  listSessionsProvenBelow({
    sessionKey,
    maxDepth: MAX_SUBTREE_DEPTH,
    limit: SESSIONS_LIST_TREE_MAX_SESSIONS,
  });
