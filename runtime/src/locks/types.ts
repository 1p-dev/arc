/**
 * The lock pool's vocabulary (private-repo/1p/plans/arc/sections/
 * 06-approvals-secrets-and-locks.md, "Locks"). One pool per installation,
 * stored in 1p.db's `locks` table (`player-one-db/locks-schema.ts`).
 */

export const LOCK_KINDS = ["exclusive", "shared"] as const;
export type LockKind = (typeof LOCK_KINDS)[number];

/** How a session is told about its claim: join the running turn, or take the next one. */
export const LOCK_WAKE_MODES = ["interrupt", "wake"] as const;
export type LockWakeMode = (typeof LOCK_WAKE_MODES)[number];

export type LockState = "held" | "waiting" | "ended";

export type LockEndReason = "released" | "expired" | "broken" | "left" | "wait-expired";

/** A wake the store owes a session; the only things that ever fire. */
export type LockNotice = "granted" | "expired" | "broken" | "wait-expired";

/** Why a claim ended that its session was never told it had (`undelivered-grant.ts`), as its row's `endNote`. */
export const GRANT_NOT_DELIVERED = "grant not delivered";
/** The same, once the session has been told that the lock was passed on. */
export const GRANT_NOT_DELIVERED_TOLD = "grant not delivered, session told since";

/** Pure. Whether the claim ended because its session could not be told of the grant. */
export function grantWasNotDelivered(row: Pick<LockRow, "endReason" | "endNote">): boolean {
  return (
    row.endReason === "released" && (row.endNote === GRANT_NOT_DELIVERED || row.endNote === GRANT_NOT_DELIVERED_TOLD)
  );
}

export type LockHolder = {
  sessionKey: string;
  agentId: string;
  arcTeam?: string;
};

export type LockRow = LockHolder & {
  id: string;
  resource: string;
  kind: LockKind;
  /** Shared only: how many may hold the resource at once. Undefined is no limit. */
  seats?: number;
  state: LockState;
  task?: string;
  reason: string;
  wakeMode: LockWakeMode;
  /** How long the claim is held once granted. */
  ttlMs: number;
  /** Held: when the claim times out. Waiting: when the waiter stops waiting. */
  expiresAt: number;
  grantedAt?: number;
  /**
   * Held, granted from the queue, and its session's turn has not started yet: when the lock may go to the next in line.
   * Its time (`ttlMs`) has not begun. Absent once the turn has started, and on a claim taken at once.
   */
  startBy?: number;
  /** Held, not started: when its session stops waiting, for its place in the queue if the lock goes on. */
  waitUntil?: number;
  /** How often the lock went to the next in line because this session's turn had not started, and when last. */
  passedOver?: number;
  passedOverAt?: number;
  endedAt?: number;
  endReason?: LockEndReason;
  endNote?: string;
  notice?: LockNotice;
  createdAt: number;
  updatedAt: number;
};
