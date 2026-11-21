/**
 * The seat keys' vocabulary. A seat key is an ordinary `ek_` API key scoped `completions`, with a `seat_keys` row
 * (`player-one-db/seat-keys-schema.ts`) saying whose it is. The gateway makes one for each coding harness it runs on
 * this machine as an ACP session (`harness-session-seat.ts`). Agents once had keys made for their seats on machines
 * (`machine:<name>`) through the `machines` tool's `seat_key`; that route is gone (harness agents plan, "Today's
 * routes"), and a row an older build left is refused and ended as `retired` (`standing.ts`).
 */

/** Why a seat key stopped working. Every one is for good: an ended key never works again. */
export const SEAT_KEY_END_REASONS = [
  /** Its session let it go: closed, idle, a one-shot turn done; on an older build's machine seat, the seat given back. */
  "released",
  /** A machine seat timed out: on rows an older build ended. */
  "expired",
  /** The operator broke a machine seat: on rows an older build ended. */
  "broken",
  /** What it stood on is gone: the gateway that held a harness session's token, or an older build's machine seat. */
  "seat-gone",
  /** Its session was halted (a manager's stop of its branch, or the operator's kill). */
  "halted",
  /** The operator turned off the switch that let agents make machine seat keys: on rows an older build ended. */
  "switch-off",
  /** The operator revoked it on the API keys page. */
  "revoked",
  /** It reached its own hard expiry. */
  "lapsed",
  /** It was being made and the making failed part way. */
  "failed",
  /** Its session no longer exists (the chat was deleted), or now runs another harness. */
  "session-gone",
  /** Its agent is no longer this installation's own local agent: jailed, deleted or now a peer's. */
  "agent-not-local",
  /**
   * It was a machine seat's key, which nothing serves any more: ended at the first sweep or request after the upgrade
   * that removed the route, so the API keys page says why.
   */
  "retired",
] as const;
export type SeatKeyEndReason = (typeof SEAT_KEY_END_REASONS)[number];

export function isSeatKeyEndReason(value: unknown): value is SeatKeyEndReason {
  return typeof value === "string" && (SEAT_KEY_END_REASONS as readonly string[]).includes(value);
}

export type SeatKeyRow = {
  /** The `api_keys` row: `ak_...`. */
  keyId: string;
  /** One per session (`harnessSessionClaimId`); on an older build's machine seat key, the lock claim it was made for. */
  claimId: string;
  /** `harness:<name>`; `machine:<name>` on an older build's machine seat key. */
  resource: string;
  /** The session the key is for (the canonical session key). */
  sessionKey: string;
  agentId: string;
  arcTeam?: string;
  task?: string;
  /** The session's project, when it has one. */
  projectId: string;
  /** Empty on a harness session's key, whose token is never stored; an older build's machine seat key kept its secret here. */
  vaultItemId: string;
  createdAt: number;
  /** The key's own hard expiry, the same instant as its `api_keys.expires_at`. */
  expiresAt: number;
  endedAt?: number;
  /** Set exactly when `endedAt` is. A reason a later image wrote and this one does not know reads as "seat-gone". */
  endReason?: SeatKeyEndReason;
  vaultRemovedAt?: number;
};

export const SEAT_KEY_LIMITS = {
  /** An ended seat key stays on the API keys page this long, then only its row and the call log keep it. */
  listedAfterEndMs: 24 * 60 * 60 * 1000,
  /** How often the gateway re-checks every live key with no request needed (`boot.ts`). */
  sweepEveryMs: 60_000,
} as const;
