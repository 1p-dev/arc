/**
 * Seat keys as the API keys page shows them: an API key an agent had made,
 * on an older build, for a seat it held on a machine, so a coding harness
 * there called this installation's models. That route is gone, and the
 * runtime ends every one (`retired`). Mirrors `SeatKeyView` in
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
  retired: "retired",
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

/** The section's sentence: what these keys were, and why none of them works. */
export const SEAT_KEYS_RETIRED_SENTENCE =
  "Keys agents had made for a seat on another machine, so a coding harness there could use your models. Agents no longer make them: a harness agent runs on a paired computer through Sidekick instead. None of these keys works any more, and each leaves this list a day after it ended.";
