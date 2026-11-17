/**
 * A harness session's own seat: the seat key the gateway makes for a coding harness it runs on this machine as an
 * ACP session, so the harness calls its models through this installation's endpoint, and the endpoint can tell, from
 * the key alone, which session, harness, place in the arc and project each request is for (Frank, 2026-11-17: "the
 * endpoint [should] tell which harness is running"; `gateway/harness-pool/caller.ts`).
 *
 * It is a `seat_keys` row like a machine seat's, so everything that reads seat keys reads it as built: the seat
 * listener serves it, the pool resolves its caller, the heartbeat reads its last use, the API keys page lists it. What
 * differs is what it stands on. A machine seat stands on a lock claim the agent holds; a harness session's seat stands
 * on the session itself, and on the gateway still holding its token (`harness-session-registry.ts`), which only the
 * process that made it ever does. The rules are pure functions here; `harness-session.ts` makes and ends the keys.
 */

import { HARNESS_SCOPE_PREFIX, harnessRoutingScope } from "../agents/harness-scope.js";
import type { SeatKeyEndReason, SeatKeyRow } from "./types.js";


/** The claim id a harness session's seat is recorded under: one live key per session (the live-claim index). */
const HARNESS_SESSION_CLAIM_PREFIX = "harness-session:";

/** The claim id of a session's seat: every key the session has had is recorded under it. */
export function harnessSessionClaimId(sessionKey: string): string {
  return `${HARNESS_SESSION_CLAIM_PREFIX}${sessionKey.trim().toLowerCase()}`;
}

/** A harness session's seat names its harness the way its routing scope does: `harness:<name>`. */
export function harnessSessionSeatResource(harness: string): string {
  return harnessRoutingScope(harness);
}

export function isHarnessSessionSeat(seat: Pick<SeatKeyRow, "resource">): boolean {
  return seat.resource.startsWith(HARNESS_SCOPE_PREFIX);
}

/** The harness a harness session's seat is for, or undefined for any other seat. */
export function harnessOfSeat(seat: Pick<SeatKeyRow, "resource">): string | undefined {
  return isHarnessSessionSeat(seat) ? seat.resource.slice(HARNESS_SCOPE_PREFIX.length) : undefined;
}

export const HARNESS_SESSION_KEY_LIMITS = {
  /**
   * A harness session's key lasts the session, which can be days of work (operator, 2026-11-13: "it might be coding
   * for days"). What bounds it is the session: it ends when the session closes, is let go or halted, and with the
   * gateway that holds its token. This is only a backstop for a session that outlives every one of those.
   */
  maxLifetimeMs: 30 * 24 * 60 * 60 * 1000,
  /**
   * A key this close to its backstop is made again at a turn's start, so no turn (48 hours at the longest,
   * `agents/timeout.ts`) meets it.
   */
  renewWithinMs: 3 * 24 * 60 * 60 * 1000,
} as const;

/** What a harness session's key's row records. */
export function harnessSessionSeatRowFor(params: {
  keyId: string;
  sessionKey: string;
  harness: string;
  agentId: string;
  arcTeam?: string;
  projectId?: string;
  now: number;
}): SeatKeyRow {
  return {
    keyId: params.keyId,
    claimId: harnessSessionClaimId(params.sessionKey),
    resource: harnessSessionSeatResource(params.harness),
    sessionKey: params.sessionKey,
    agentId: params.agentId,
    ...(params.arcTeam ? { arcTeam: params.arcTeam } : {}),
    projectId: params.projectId ?? "",
    // The token is in the gateway's memory and the harness's environment, never in the vault.
    vaultItemId: "",
    createdAt: params.now,
    expiresAt: params.now + HARNESS_SESSION_KEY_LIMITS.maxLifetimeMs,
  };
}

export type HarnessSessionSeatStandingInput = {
  seat: SeatKeyRow;
  now: number;
  /** This gateway holds the key's token for the seat's session. */
  held: boolean;
  sessionExists: boolean;
  /** A halt standing on the session's row. */
  haltedAt: number | undefined;
  /** The harness the session's row runs (`acp.agent`), when it has an ACP block yet. */
  acpAgent: string | undefined;
};

export type HarnessSessionSeatStanding = { stands: true } | { stands: false; reason: SeatKeyEndReason };

/**
 * Whether a harness session's key may still authenticate. No switch: the gateway makes it, as it makes the session's
 * MCP credential, and no agent can ask for one.
 */
export function decideHarnessSessionSeatStanding(input: HarnessSessionSeatStandingInput): HarnessSessionSeatStanding {
  const { seat, now } = input;
  if (seat.endedAt !== undefined) {
    return { stands: false, reason: seat.endReason ?? "seat-gone" };
  }
  if (!Number.isFinite(now) || !(seat.expiresAt > now)) {
    return { stands: false, reason: "lapsed" };
  }
  // A key whose token this gateway does not hold was made by one that has gone: no harness process outlives it.
  if (!input.held) {
    return { stands: false, reason: "seat-gone" };
  }
  if (!input.sessionExists) {
    return { stands: false, reason: "session-gone" };
  }
  if (input.haltedAt !== undefined) {
    return { stands: false, reason: "halted" };
  }
  // The row gains its ACP block only once its harness session exists, after the first start the key is handed to
  // (the harness lists its models there); a row that runs another harness is a session reused for something else.
  const acpAgent = input.acpAgent?.trim().toLowerCase();
  if (acpAgent !== undefined && acpAgent !== harnessOfSeat(seat)) {
    return { stands: false, reason: "session-gone" };
  }
  return { stands: true };
}

/** Whether a live key is close enough to its backstop to be made again at a turn's start. */
export function harnessSessionKeyDueForRenewal(seat: Pick<SeatKeyRow, "expiresAt">, now: number): boolean {
  return seat.expiresAt - now <= HARNESS_SESSION_KEY_LIMITS.renewWithinMs;
}
