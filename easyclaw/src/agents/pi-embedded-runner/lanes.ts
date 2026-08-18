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
export function turnClassForGlobalLane(lane: string): TurnClass | null {
  switch (lane) {
    case CommandLane.Main:
      return "interactive";
    case CommandLane.Subagent:
    case CommandLane.Engram:
    case CommandLane.Cron:
      return "background";
    default:
      return null;
  }
}
