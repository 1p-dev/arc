import { turnOriginIsOperator } from "../pins/turn-origin-is-operator.js";
import type { SessionOwnerAuthoritySource } from "../session-owner-authority.js";
import { resolveSubagentReach } from "../subagent-reach.js";

/**
 * Whether this turn may change what a session keeps or what it costs: its
 * pins (`pins-tool.ts`) and its compaction settings (`compaction-tool.ts`).
 *
 * - `reach`: a sandboxed session, a turn a remote peer started, a chat another
 *   instance opened, and a tool built without its run's facts (the HTTP
 *   `/tools/invoke` route), which cannot show it is none of those
 *   (`agents/subagent-reach.ts`).
 * - `outside`: a turn whose origin is not the operator's
 *   (`pins/turn-origin-is-operator.ts`): one a channel contact, a hook, a scheduled
 *   job, an app on the API or another instance started, through however many
 *   sessions, and one that carries no origin.
 *
 * Undefined when the turn may: the operator's, and work the operator's turns
 * passed on.
 */
export type InsideTurnRefusal = "reach" | "outside";

/**
 * Who counts as outside, as a refusal for `outside` says it: the start of the
 * sentence, which each tool ends with what it cannot do.
 */
export const OUTSIDE_TURN_WHO =
  "This turn came from outside this installation (a channel contact, another instance, a hook or an app on the API, a scheduled job one of them set or whose creator is unknown, or work one of them passed on)";

/**
 * Who may, as a refusal for `outside` ends: a timer, a scheduled job and a
 * teammate's message act as whoever set or sent them, and a job made in the
 * dashboard's scheduler is the operator's.
 */
export const INSIDE_TURN_WHO =
  "The operator's own turns can, and a timer, a scheduled job or a teammate's message that one of them set or sent acts as that turn, as does a job made in the scheduler.";

export type InsideTurnCaller = {
  sessionKey: string;
  sandboxed?: boolean;
  runId?: string;
  senderIsOwner?: boolean;
  ownerAuthoritySource?: SessionOwnerAuthoritySource;
};

export function readInsideTurnRefusal(caller: InsideTurnCaller): InsideTurnRefusal | undefined {
  const { sessionKey, sandboxed, runId, senderIsOwner } = caller;
  if (resolveSubagentReach({ sessionKey, sandboxed, runId, senderIsOwner }) !== "descendants") {
    return "reach";
  }
  if (!turnOriginIsOperator(runId)) {
    return "outside";
  }
  return undefined;
}
