/**
 * One change of a session's pins at a time. The agent loop runs the calls of
 * one message side by side, and a change reads the session, weighs the item,
 * writes and then reads the list it answers with. Side by side, an add and a
 * remove each answered with a list from the middle of the other. In order, the
 * list a change returns is the one it left.
 */
import { KeyedAsyncQueue } from "../../plugin-sdk/keyed-async-queue.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

const pinChanges = resolveGlobalSingleton(Symbol.for("player-one.pins.changes"), () => new KeyedAsyncQueue());

/** Runs one change of this session's pins after every change asked for before it, failed ones included. */
export function onePinChangeAtATime<T>(sessionKey: string, change: () => Promise<T>): Promise<T> {
  return pinChanges.enqueue(sessionKey.trim().toLowerCase(), change);
}
