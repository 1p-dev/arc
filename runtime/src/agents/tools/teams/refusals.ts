/**
 * The refusals both team tools share.
 *
 * The teams store answers a refusal as a value with a sentence the caller can
 * act on (`TeamRefusal`, `teams/types.ts`). The tools hand it to the model
 * unchanged, marked as a refusal (`toolRefusalResult`) so the platform does
 * not read the store saying no as a fault. Every `TeamRefusalCode` is in
 * `PLATFORM_REFUSAL_CODES`; `refusals.test.ts` holds the two in step by
 * reading the union from `teams/types.ts`, because this module is not a tool
 * and the refusal census (`tool-refusal.producers.ts`) does not scan it.
 */

import type { TeamRefusal } from "../../../teams/types.js";
import { toolErrorResult, toolRefusalResult } from "../registry/tool-result.js";

type TeamToolResult = ReturnType<typeof toolRefusalResult>;

export function teamStoreRefusal(refused: TeamRefusal): TeamToolResult {
  return toolRefusalResult(refused.code, refused.message);
}

/** A jailed agent is never a member and is never given these tools; this holds if a policy ever does. */
export function sandboxedTeamRefusal(): TeamToolResult {
  return toolRefusalResult(
    "access_denied",
    "Teams are not available to a sandboxed agent. The operator manages teams on the Teams page.",
  );
}

/** The run's context named no agent: a wiring fault, not the model's mistake. */
export function unknownTeamCallerFault(): ReturnType<typeof toolErrorResult> {
  return toolErrorResult(
    "no_agent_id",
    "This run does not say which agent is calling, so it cannot tell whose teams these are or whether you may change one.",
  );
}
