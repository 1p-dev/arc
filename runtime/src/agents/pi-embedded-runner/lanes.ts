import { CommandLane } from "../../process/lanes.js";
import type { TurnClass } from "../../process/turn-budget.js";

export function resolveSessionLane(key: string) {
  const cleaned = key.trim() || CommandLane.Main;
  return cleaned.startsWith("session:") ? cleaned : `session:${cleaned}`;
}

export function resolveGlobalLane(lane?: string) {
  const cleaned = lane?.trim();
  // Cron jobs hold the cron lane slot; inner operations must use nested to avoid deadlock.
  if (cleaned === CommandLane.Cron) {
    return CommandLane.Nested;
  }
  return cleaned ? cleaned : CommandLane.Main;
}

export function resolveEmbeddedSessionLane(key: string) {
  return resolveSessionLane(key);
}

/**
 * Turn-budget class for a global lane (#223). Main is interactive (reserved
 * slots, dispatches first); subagent/engram/cron are background. Null means
 * exempt: the nested lane holds inner operations of a turn that already
 * holds a slot (counting it would self-deadlock a cron job waiting on its
 * own inner op), and dynamic lanes (auth probes) are short-lived
 * serialisation lanes, not turn loops.
 */
/**
 * Budget class for one run, from the lane the CALLER requested and the lane
 * it will execute in. The distinction exists for cron: resolveGlobalLane
 * rewrites "cron" to the nested lane (the scheduler wrapper holds the cron
 * LANE slot), but the run is still a full turn loop and must count against
 * the budget — classifying from the resolved lane alone exempts every cron
 * turn. There is no deadlock in counting it: the scheduler wrapper holds no
 * turn slot, and the cron turn's own inner operations arrive as "nested"
 * requests, which stay exempt below.
 */
export function turnClassForRun(requestedLane: string | undefined, globalLane: string): TurnClass | null {
  if (requestedLane?.trim() === CommandLane.Cron) {
    return "background";
  }
  return turnClassForGlobalLane(globalLane);
}

export function turnClassForGlobalLane(lane: string): TurnClass | null {
  // The cast is erased; `default` is what actually handles a lane outside the enum.
  switch (lane as CommandLane) {
    case CommandLane.Main:
      return "interactive";
    case CommandLane.Subagent:
    case CommandLane.Engram:
    case CommandLane.Cron:
    // A public link's visitors: the reserved interactive slots stay the operator's.
    case CommandLane.Open:
      return "background";
    default:
      return null;
  }
}
