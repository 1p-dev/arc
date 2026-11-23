/**
 * The turn number the transcript stamps on a reply is a check on whether two replies are one turn (`continues` in
 * `build-thread-layout.ts`), and it has to know when a new number is expected. A message between agents wakes the
 * agent, so the reply to a message the agent asked for may carry a turn of its own, and the check must not cut an
 * exchange at its messages. A message nobody asked for, however, starts a turn that has nothing to do with the one
 * before it, however long before it ended.
 *
 * `sent`: the agent has messaged a teammate (an outgoing message, or a reply that only did that) and waits.
 * `answered`: a message has come back, so the next reply is the reply to it and may be numbered as a turn of its own.
 * `none`: neither; a new number on the next reply is a new turn.
 */
import type { RowClass } from "./classify-row";

export type Exchange = "none" | "sent" | "answered";

/** The exchange after a row joined the turn. */
export function nextExchange(state: Exchange, cls: RowClass): Exchange {
  if (cls.kind === "team") {
    if (cls.outgoing) return "sent";
    return state === "sent" ? "answered" : state;
  }
  if (cls.kind === "reply") {
    if (cls.teammateStep) return "sent";
    return state === "answered" ? "none" : state;
  }
  return state;
}
