/**
 * The routing context of a web chat's next turn, for a caller that asks
 * before the turn runs: the picker's "It gives X now" (routing.test with
 * `chatSessionKey`). The same inputs the turn reads for a message typed in
 * the web app (commands/agent.ts and the agent RPC): the chat's agent, its
 * session key, the web chat's channel, what the key says about the run, and
 * the capability scope a worker keeps across its runs. A caller's explicit
 * scope or surface for one run is not known before it, and is not guessed.
 */

import type { SessionPoolAssignedBy } from "../../config/sessions/types.js";
import { readSessionProjectId } from "../../projects/pool-read.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel.js";
import { deriveRoutingContextFromSessionKey, type RoutingContext } from "./providers.js";

export function chatRoutingContext(params: {
  sessionKey: string;
  /** The agent the caller names; the session key's agent otherwise. */
  agentId?: string;
  /** The chat's stored row, when it exists yet. */
  entry?: {
    subagentRoutingScope?: string;
    poolId?: string;
    poolAssignedBy?: SessionPoolAssignedBy;
    poolInheritedFromOperator?: true;
  };
  /** Explicit project ID override when already resolved by the caller. */
  projectId?: string;
}): RoutingContext {
  const { sessionKey } = params;
  const scope = params.entry?.subagentRoutingScope?.trim();
  const poolId = params.entry?.poolId?.trim();
  // Only a chat that has a pool has someone who assigned it.
  const poolAssignedBy = poolId ? params.entry?.poolAssignedBy : undefined;
  const poolInheritedFromOperator = poolId && params.entry?.poolInheritedFromOperator === true ? true : undefined;
  const projectId = params.projectId?.trim() || readSessionProjectId(sessionKey);
  return {
    agentId: params.agentId ?? resolveAgentIdFromSessionKey(sessionKey),
    sessionId: sessionKey,
    messageChannel: INTERNAL_MESSAGE_CHANNEL,
    ...deriveRoutingContextFromSessionKey(sessionKey),
    ...(scope ? { scope } : {}),
    ...(poolId ? { poolId } : {}),
    ...(poolAssignedBy ? { sessionPoolAssignedBy: poolAssignedBy } : {}),
    ...(poolInheritedFromOperator ? { sessionPoolInheritedFromOperator: true as const } : {}),
    ...(projectId ? { projectId } : {}),
  };
}
