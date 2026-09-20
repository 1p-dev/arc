/**
 * Canon fact: the lifecycle of one A2A grant, and which way it points.
 *
 * A grant is one human approval to use one published agent in one direction. It
 * is not the peer, it is not the published agent and it is not the local
 * registration; those three have their own lifecycles and their own rows
 * (`a2a/store.ts`). Two instances that import each other hold two grants with
 * two ids, and revoking one says nothing about the other.
 *
 * `direction` is the AUTHORIZATION direction, never the transport direction. An
 * `export` grant is one this instance issued: a named peer may call one of our
 * published agents. An `import` grant is one a peer issued to us. A reply
 * travelling back down an export grant's connection is still that export
 * grant's traffic; it does not become an import.
 *
 * `state` has exactly one usable value. `pending` means a human has not
 * approved it yet, and `revoked` is terminal -- a revoked grant is never
 * reopened, because reopening one would make "revoke" mean "pause". A second
 * approval mints a new grant id, which is what makes the audit trail readable
 * and what stops a resurrected grant from carrying a revoked grant's
 * conversations.
 *
 * Stated here rather than in the store so the tools, the UI projection and the
 * authorization path all compare against one vocabulary; `isA2aGrantUsable` is
 * the only comparator any of them should call.
 */

export const A2A_GRANT_STATES = ["pending", "active", "revoked"] as const;

export type A2aGrantState = (typeof A2A_GRANT_STATES)[number];

export const A2A_GRANT_DIRECTIONS = ["import", "export"] as const;

export type A2aGrantDirection = (typeof A2A_GRANT_DIRECTIONS)[number];

export function isA2aGrantState(value: unknown): value is A2aGrantState {
  return typeof value === "string" && (A2A_GRANT_STATES as readonly string[]).includes(value);
}

export function isA2aGrantDirection(value: unknown): value is A2aGrantDirection {
  return typeof value === "string" && (A2A_GRANT_DIRECTIONS as readonly string[]).includes(value);
}

/**
 * May this grant authorize work right now?
 *
 * Only `active`. An unreadable or unrecognised value denies, because the one
 * caller that asks is the one deciding whether to let a remote instance in.
 */
export function isA2aGrantUsable(state: unknown): boolean {
  return state === "active";
}

/** The direction a grant must have to admit an INCOMING request from a peer. */
export const A2A_INCOMING_GRANT_DIRECTION: A2aGrantDirection = "export";

/** The direction a grant must have before this instance may CALL a peer. */
export const A2A_OUTGOING_GRANT_DIRECTION: A2aGrantDirection = "import";
