import { isTurnFromInside } from "../pins/turn-from-inside.js";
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
 *   (`pins/turn-from-inside.ts`): one a channel contact, a hook, a scheduled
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
  "This turn came from outside this installation (a channel contact, another instance, a hook, a scheduled run or an app on the API, or work one of them passed on)";

/** Who may, as a refusal for `outside` ends: a timer and a teammate's message act as the turn that sent them. */
export const INSIDE_TURN_WHO =
  "The operator's own turns can, and a timer or a teammate's message that one of them sent acts as that turn.";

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
  if (!isTurnFromInside(runId)) {
    return "outside";
  }
  return undefined;
}
