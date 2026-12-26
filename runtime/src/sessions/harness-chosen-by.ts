/**
 * What chose the harness a chat runs on (`SessionEntry.harnessChosenBy`), recorded once with its `sessionTarget`.
 * Kept beside the target and not in it: the target's reader refuses a key it doesn't know.
 */

import type { HarnessChosenBy } from "../config/sessions/types.js";

/** The stored answer, or undefined for none and for anything that isn't one. */
export function readHarnessChosenBy(value: unknown): HarnessChosenBy | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const { by, ruleId } = value as { by?: unknown; ruleId?: unknown };
  switch (by) {
    case "you":
    case "agent":
    case "agent-default":
    case "auto":
      return { by };
    case "rule":
      return typeof ruleId === "string" && ruleId ? { by, ruleId } : undefined;
    default:
      return undefined;
  }
}

/** What chose the harness of a start nobody picked one for. Undefined where no answer is true. */
export function harnessChosenByStart(params: {
  /** The routing entry the start took names a harness. */
  named: boolean;
  /** The rule that entry is from; absent for a routing profile's. */
  ruleId?: string;
  /** The harness is another than the agent's own. */
  switched?: boolean;
  /** The start asked for Auto by name. */
  askedAuto?: boolean;
}): HarnessChosenBy | undefined {
  if (!params.named) {
    return { by: params.askedAuto ? "auto" : "agent-default" };
  }
  if (params.ruleId) {
    return { by: "rule", ruleId: params.ruleId };
  }
  // The agent's routing profile: its own setup only while it keeps the agent's own harness.
  return params.switched ? undefined : { by: "agent-default" };
}
