/**
 * The turn number the runtime stamps (`entryLocators[].turnNo`) is on the operator's own row and on a message between
 * agents that comes in, because both wake the agent. It is never on a reply. So the turn a block belongs to is told
 * by the row that opened it, and an incoming message with a turn the block never had starts a new one (`startsTurn`),
 * unless the agent asked for it: the answer to a message the agent sent comes numbered as a turn of its own, and the
 * exchange must not be cut at its answers. A message nobody asked for, however, starts a turn that has nothing to do
 * with the one before it, however long before it ended.
 *
 * `asked`: the messages the agent has sent that no message has answered yet. A fan-out is several at once, and each
 * answer settles one.
 * `calls`: those of them a reply only sent (`teammateStep`) and no card has recorded yet. The card of a message is the
 * same message, so it is not counted twice.
 */
import type { RowClass } from "./classify-row";

export type Exchange = { asked: number; calls: number };

export const NO_EXCHANGE: Exchange = { asked: 0, calls: 0 };

/** The exchange after a row joined the turn. */
export function nextExchange(state: Exchange, cls: RowClass): Exchange {
  if (cls.kind === "team") {
    if (cls.outgoing) {
      return state.calls > 0 ? { asked: state.asked, calls: state.calls - 1 } : { asked: state.asked + 1, calls: state.calls };
    }
    const asked = Math.max(0, state.asked - 1);
    return { asked, calls: Math.min(state.calls, asked) };
  }
  if (cls.kind === "reply" && cls.teammateStep) return { asked: state.asked + 1, calls: state.calls + 1 };
  return state;
}

/**
 * Whether an incoming message starts a new turn: nobody asked for it, and the turn it carries is not one the block
 * opened with. Where either side has no turn (the operator's row just sent, a message not yet in the transcript) it
 * is position that decides, so it does not.
 */
export function startsTurn(state: Exchange, opened: readonly number[], incoming: readonly number[]): boolean {
  if (state.asked > 0 || opened.length === 0 || incoming.length === 0) return false;
  return !incoming.some((turnNo) => opened.includes(turnNo));
}
