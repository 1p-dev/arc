/**
 * `connections request` is the gateway's own call to a provider, so the native broker, which holds
 * a use binding to its limits, never sees it. This holds the same limit on that path: at most a
 * capability's `maxConcurrentRequests` calls to one connection at a time, the rest waiting their
 * turn in the order they came. Several agents, or one agent's parallel tool calls, would otherwise
 * reach a provider at once on a connection its limits say takes one call.
 */
import { ConnectionFailure } from "./failures.js";

/** More waiting than this is a caller fanning out, and a queue that long outlasts its own timeouts. */
const MAX_WAITING = 32;

type Lane = { active: number; waiting: Array<() => void> };

export type ConnectionRequestGate = <T>(
  input: { connectionId: string; adapter: string; maxConcurrent: number },
  call: () => Promise<T>,
) => Promise<T>;

export function createConnectionRequestGate(): ConnectionRequestGate {
  const lanes = new Map<string, Lane>();
  return async (input, call) => {
    const limit = Math.max(1, Math.floor(input.maxConcurrent));
    const lane = lanes.get(input.connectionId) ?? { active: 0, waiting: [] };
    lanes.set(input.connectionId, lane);
    if (lane.active < limit) {
      lane.active += 1;
    } else {
      if (lane.waiting.length >= MAX_WAITING) {
        throw new ConnectionFailure(
          "invalid_request",
          "Too many calls to this connection are waiting. Make them one after another.",
          input.adapter,
        );
      }
      // Whoever finishes hands its place straight to the first in line, so `active` stays as it is.
      await new Promise<void>((resolve) => lane.waiting.push(resolve));
    }
    try {
      return await call();
    } finally {
      const next = lane.waiting.shift();
      if (next) {
        next();
      } else {
        lane.active -= 1;
        if (lane.active === 0) {
          lanes.delete(input.connectionId);
        }
      }
    }
  };
}
