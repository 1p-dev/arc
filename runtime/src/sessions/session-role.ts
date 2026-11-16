/**
 * A session's role: one field on its row (`SessionEntry.role`), named by
 * `teammate` start for the session it creates. Free text, so "manager",
 * "worker" and "specialist" are the common words and any other is kept as
 * written; nothing here checks a spelling (Frank, 2026-11-11, the unified
 * role: role is core and shared, and Arc's own team id is Arc's).
 *
 * What a role means is the reader's to say. For Arc a manager leads and every
 * other role is a worker (`arcRoleOf`): what the journal stamps for every
 * session a start gave a role, in an arc or not, and what the role pills show
 * in an arc.
 */

/** The role that leads, for Arc: the one word a reader acts on. */
export const MANAGER_ROLE = "manager";

/** The two meanings Arc gives a role: its journal stamps and filters, and its pills. */
export const ARC_ROLES = [MANAGER_ROLE, "worker"] as const;
export type ArcRole = (typeof ARC_ROLES)[number];

/** As long as a label's slug: a role is a word or two, never a paragraph. */
const MAX_ROLE_LENGTH = 64;

/** Whether a stored role is the manager's, whatever its case or surrounding space. */
export function isManagerRole(role: string | undefined | null): boolean {
  return typeof role === "string" && role.trim().toLowerCase() === MANAGER_ROLE;
}

/** Arc's reading of a role: a manager leads, any other role is a worker, and no role is none. */
export function arcRoleOf(role: string | undefined | null): ArcRole | undefined {
  if (typeof role !== "string" || !role.trim()) {
    return undefined;
  }
  return isManagerRole(role) ? MANAGER_ROLE : "worker";
}

/** `role` as `teammate` start takes it: trimmed text, 1 to 64 characters, or absent. */
export function parseSessionRole(value: unknown): { ok: true; value?: string } | { ok: false; message: string } {
  if (value == null) {
    return { ok: true };
  }
  const role = typeof value === "string" ? value.trim() : "";
  if (!role || role.length > MAX_ROLE_LENGTH) {
    return {
      ok: false,
      message: `role must be a word or two, such as "manager", "worker" or "specialist": 1 to ${MAX_ROLE_LENGTH} characters.`,
    };
  }
  return { ok: true, value: role };
}
