/**
 * The seat keys' vocabulary (private-repo/1p/plans/machines/PLAN.md,
 * "Inference, usage and the seat's key"). A seat key is an ordinary `ek_` API
 * key scoped `completions`, made for one session's seat on one machine, and a
 * `seat_keys` row (`player-one-db/seat-keys-schema.ts`) saying which seat.
 */

/** Why a seat key stopped working. Every one is for good: an ended key never works again. */
export const SEAT_KEY_END_REASONS = [
  /** Its holder gave the seat back. */
  "released",
  /** The seat timed out. */
  "expired",
  /** The operator broke the seat. */
  "broken",
  /** No held claim stands for it any more, for a reason the pool no longer says (a restart, a pruned row). */
  "seat-gone",
  /** Its holder was halted (a manager's stop of its branch, or the operator's kill). */
  "halted",
  /** The operator turned the switch off. */
  "switch-off",
  /** The operator revoked it on the API keys page. */
  "revoked",
  /** It reached its own hard expiry (`SEAT_KEY_LIMITS.maxLifetimeMs`). */
  "lapsed",
  /** It was being made and the making failed part way. */
  "failed",
  /** Its holder's session no longer exists (the chat was deleted). */
  "session-gone",
  /** Its agent is no longer this installation's own local agent: jailed, deleted or now a peer's. */
  "agent-not-local",
] as const;
export type SeatKeyEndReason = (typeof SEAT_KEY_END_REASONS)[number];

export function isSeatKeyEndReason(value: unknown): value is SeatKeyEndReason {
  return typeof value === "string" && (SEAT_KEY_END_REASONS as readonly string[]).includes(value);
}

export type SeatKeyRow = {
  /** The `api_keys` row: `ak_...`. */
  keyId: string;
  /** The lock claim (`locks.id`) the key was made for. */
  claimId: string;
  /** `machine:<name>`. */
  resource: string;
  /** The claim's holder, as the pool records it (the canonical session key). */
  sessionKey: string;
  agentId: string;
  arcTeam?: string;
  task?: string;
  /**
   * The coding harness a key on a machine was made for (`claude`, `codex`, ...), when its maker named one: the
   * endpoint serves the key from that harness's own account list. Absent on a harness session's own key, whose
   * `resource` names its harness.
   */
  harness?: string;
  /** The project the vault item belongs to. */
  projectId: string;
  vaultItemId: string;
  createdAt: number;
  /** The key's own hard expiry, the same instant as its `api_keys.expires_at`. */
  expiresAt: number;
  endedAt?: number;
  /** Set exactly when `endedAt` is. A reason a later image wrote and this one does not know reads as "seat-gone". */
  endReason?: SeatKeyEndReason;
  vaultRemovedAt?: number;
};

/**
 * The limits a seat key is made under, each with its reason. Not canon: no
 * other module needs them, and the docs quote them from here.
 */
export const SEAT_KEY_LIMITS = {
  /**
   * A seat key is good for 24 hours at most, whatever its seat does. A claim
   * can be renewed for ever, so the seat alone would bound nothing if every
   * other check failed; a day covers the longest single claim the pool grants
   * (`LOCK_LIMITS.maxTtlMinutes`) and an overnight harness run, and a harness
   * that runs longer is started again with a fresh key.
   */
  maxLifetimeMs: 24 * 60 * 60 * 1000,
  /**
   * New keys one session may have made in any hour. A second request for a
   * seat that already has a live key is given that key and counts nothing, so
   * this bounds only churn: a session that takes and gives back seats in a
   * loop, asking for a key each time.
   */
  makesPerSessionPerHour: 6,
  /**
   * Live seat keys across the installation. A backstop, not a rate: each
   * session has its own hourly bound, and an agent that starts many sessions
   * and seats would otherwise mint a key for each. The endpoint test of
   * 2026-11-11 ran ten harnesses at once; this leaves room for several times
   * that.
   */
  maxLive: 64,
  /**
   * New seat keys across the installation in any hour: ten sessions each at
   * their own bound, about the most harnesses the endpoint test ran at once.
   * Counted on `created_at`, failed attempts included.
   */
  makesPerHour: 60,
  /**
   * The longest a seat key's vault write may take before the making is given
   * up (`make.ts`). It is a single local SQLite write and takes milliseconds;
   * every new key across the installation waits behind it, so one that hangs
   * must not stop the rest for longer than this.
   */
  vaultWriteMs: 10_000,
  /** An ended seat key stays on the API keys page this long, then only its row and the call log keep it. */
  listedAfterEndMs: 24 * 60 * 60 * 1000,
  /** How often the gateway re-checks every live key with no request needed (`boot.ts`). */
  sweepEveryMs: 60_000,
} as const;

export const HOUR_MS = 60 * 60 * 1000;
