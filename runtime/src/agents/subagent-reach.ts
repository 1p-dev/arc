import { getAgentRunContext } from "../infra/agent-events.js";
import { isRemotePeerInputProvenance } from "../sessions/input-provenance.js";
import { isA2aSessionKeyShape } from "../sessions/session-key-utils.js";

/**
 * How far a turn reaches into the tree below its session (arc).
 *
 * `descendants` is authority by position: any session below, at any depth, may
 * be seen, steered and stopped. `children` is the rule before arc: only the
 * sessions this one spawned itself, and no view above it.
 *
 * Positional authority is for the operator's own sessions. A sandboxed
 * session, a turn a remote peer started, and a chat another instance opened
 * keep the narrower rule, as they keep `tools.sessions.visibility` clamped to
 * the sessions they spawned (`agents/tools/sessions-access.ts`). The
 * operator's own harness acting for them is the owner, not a peer.
 *
 * Fail closed: the wider reach needs the run to SAY it is not sandboxed and
 * which run it is. The embedded run always does; a tool built without those
 * facts (the HTTP `/tools/invoke` route, a skill command's inline tool call)
 * cannot show it is not a jailed agent or a peer's turn, so it keeps the rule
 * before arc (adversarial review of lane A, finding 1).
 */
export type SubagentReach = "descendants" | "children";

export function resolveSubagentReach(params: {
  sessionKey?: string;
  sandboxed?: boolean;
  runId?: string;
  senderIsOwner?: boolean;
}): SubagentReach {
  if (params.sandboxed !== false || !params.runId?.trim()) {
    return "children";
  }
  if (params.sessionKey && isA2aSessionKeyShape(params.sessionKey)) {
    return "children";
  }
  const provenance = getAgentRunContext(params.runId)?.inputProvenance;
  if (isRemotePeerInputProvenance(provenance) && params.senderIsOwner !== true) {
    return "children";
  }
  return "descendants";
}
