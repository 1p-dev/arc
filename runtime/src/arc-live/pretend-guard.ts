/**
 * Which projects are pretend is the operator's: a test agent that could empty the list would take the fence off the
 * project it tests in. An agent reaches the config through `site_admin` and the config RPCs. The RPCs refuse a write
 * that changes the `arc` section; `site_admin` allows it only through the confirm step (`pretend-confirm.ts`), the one
 * way an agent that must set it (the Ops lead) can. The operator's own write is not refused. By value and pure, so
 * both writers ask the same question (as `signed-requests/agent-write-guard.ts` does for its section).
 */

import { isDeepStrictEqual } from "node:util";
import { ownField } from "../signed-requests/mcp-auth.js";

/** The config paths an agent's write would change that only the operator may change. Empty when there are none. */
export function changedOperatorOnlyArcPaths(before: unknown, after: unknown): string[] {
  return isDeepStrictEqual(ownField(before, "arc") ?? null, ownField(after, "arc") ?? null) ? [] : ["arc"];
}

export const ARC_AGENT_WRITE_REFUSAL =
  "the arc section, which names the projects whose Live arc is a pretend one, is the operator's to change (Admin, or the config file); an agent changes it only through site_admin update_config, which asks for a confirm (pretend-confirm.ts), and a plain config write is refused";
