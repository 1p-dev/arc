/**
 * Per-account cooldown transitions, broadcast as `cooldowns.changed` so the
 * header chip greys / un-greys (and a toast can fire) the instant an account
 * cools, rather than on the next `cooldowns.list` poll. Advisory only:
 * `usageStats` is the authoritative state and `cooldowns.list` is the source of
 * truth; this is just a nudge to refetch/grey now.
 *
 * The gateway (`server.impl`) wires the sink to `broadcast("cooldowns.changed",
 * ...)`. The cooldown coordinator emits on `set`; the `cooldowns.clear` RPC
 * emits on `cleared`. Natural expiry needs no event -- the UI already holds
 * `until` and un-greys itself once `now > until`.
 */
export type CooldownEvent =
  | { type: "set"; profileId: string; provider: string; until: number; reason: string }
  | { type: "cleared"; profileId: string; provider: string };

type CooldownEventSink = (event: CooldownEvent) => void;

let sink: CooldownEventSink | null = null;

/** Wire the broadcast (gateway). Pass null to detach (also the test seam). */
export function setCooldownEventSink(fn: CooldownEventSink | null): void {
  sink = fn;
}

/** Fire-and-forget; emitting must never throw into the cooldown path. */
export function emitCooldownEvent(event: CooldownEvent): void {
  if (!sink) {
    return;
  }
  try {
    sink(event);
  } catch {
    // advisory only -- a broadcast failure must not disrupt cooldown bookkeeping.
  }
}
