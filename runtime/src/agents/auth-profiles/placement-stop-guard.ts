/**
 * How far an account is used before it takes no new session (`auth.placement.stopPercentLeft`) is the operator's,
 * never an agent's: it decides how much of every paid account's window new sessions may spend (D-1217). An agent
 * reaches the config through `site_admin` and the config RPCs; a write from either that sets, changes or removes it is
 * refused, and the operator's own write is not. By value and pure, so both writers ask the same question (as
 * `push/config-write-guard.ts` does for its section).
 */

import { isDeepStrictEqual } from "node:util";
import { ownField } from "../../signed-requests/mcp-auth.js";

function stopOf(config: unknown): unknown {
  return ownField(ownField(ownField(config, "auth"), "placement"), "stopPercentLeft");
}

/** The operator-only placement paths an agent's write would change. Empty when there are none. */
export function changedOperatorOnlyPlacementStopPaths(before: unknown, after: unknown): string[] {
  return isDeepStrictEqual(stopOf(before) ?? null, stopOf(after) ?? null) ? [] : ["auth.placement.stopPercentLeft"];
}

export const PLACEMENT_STOP_AGENT_WRITE_REFUSAL =
  "how full an account may get before it takes no new session (auth.placement.stopPercentLeft) is the operator's to change (Admin, or the config file); an agent cannot set, change or remove it";
