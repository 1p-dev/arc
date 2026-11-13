import { getAgentRunContext } from "../../infra/agent-events.js";
import { isTurnFromInside, readTurnProvenance } from "../pins/turn-from-inside.js";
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
 * - `outside`: a turn from outside this installation: a channel contact, a
 *   hook or cron run, or an app on the HTTP API (`pins/turn-from-inside.ts`).
 *
 * Undefined when the turn may: the operator, a timer, a notice, a flow or a
 * teammate's message.
 */
export type InsideTurnRefusal = "reach" | "outside";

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
  const run = runId ? getAgentRunContext(runId) : undefined;
  if (!isTurnFromInside({ ...caller, provenance: run ? readTurnProvenance(run) : undefined })) {
    return "outside";
  }
  return undefined;
}
