/**
 * Seat keys as the API keys page shows them: an API key an agent had made
 * for a seat it holds on a machine, so a coding harness there calls this
 * installation's models. Mirrors `SeatKeyView` in
 * runtime/src/seat-keys/view.ts, which `apikeys.list` attaches to each seat
 * key's record as `seat`.
 */

export type SeatKeyView = {
  resource: string;
  machine: string;
  claimId: string;
  sessionKey: string;
  agentId: string;
  /** The arc division the holder was in. */
  division?: string;
  task?: string;
  endedAt?: number;
  endReason?: string;
};

/**
 * Why a seat key stopped working, in the page's words. Keyed by the runtime's
 * reasons (`SEAT_KEY_END_REASONS` in runtime/src/seat-keys/types.ts); one the
 * page does not know reads as plain "ended", so a reason a later runtime adds
 * never shows as a blank.
 */
const END_REASON_LABELS: Record<string, string> = {
  released: "seat given back",
  expired: "seat timed out",
  broken: "seat broken",
  "seat-gone": "seat ended",
  halted: "holder halted",
  "switch-off": "switch turned off",
  revoked: "revoked",
  lapsed: "expired",
  failed: "not made",
  "session-gone": "chat deleted",
  "agent-not-local": "agent no longer local",
};

export function seatKeyEndLabel(reason: string | undefined): string {
  return (reason && END_REASON_LABELS[reason]) || "ended";
}

/** Who holds the seat, as a short line: the agent and the session's own name. */
export function seatKeyHolderLabel(seat: SeatKeyView): string {
  const parts = seat.sessionKey.split(":");
  const tail = parts.length > 2 ? parts.slice(2).join(":") : seat.sessionKey;
  return `${seat.agentId} · ${tail}`;
}

/** The sentence beside the operator's switch: what turning it on allows. */
export const SEAT_KEYS_SWITCH_SENTENCE =
  "When this is on, an agent working on another machine can have a key made for its seat there, so a coding harness on that machine can use this installation's models. The key can only call models, is kept in the Vault where the agent cannot read it, and stops working when the seat ends, when the agent is halted, or after a day. Turning this off stops every seat key at once.";
