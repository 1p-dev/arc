/**
 * The routing context of a web chat's next turn, for a caller that asks
 * before the turn runs: the picker's "It gives X now" (routing.test with
 * `chatSessionKey`). The same inputs the turn reads for a message typed in
 * the web app (commands/agent.ts and the agent RPC): the chat's agent, its
 * session key, the web chat's channel, what the key says about the run, and
 * the capability scope a worker keeps across its runs. A caller's explicit
 * scope or surface for one run is not known before it, and is not guessed.
 */

import { readSessionProjectId } from "../../projects/pool-read.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel.js";
import { lookupMigratedProfile } from "./migration-redirects.js";
import { deriveRoutingContextFromSessionKey, type RoutingContext } from "./providers.js";
import { sessionRowRoutingPoolInput, type SessionRowPoolFields } from "./session-pool-rule.js";

/** The account a session's row holds, picked or placed, as its route reads it (`RoutingContext.chatAccount`). */
export function sessionRowAccountInput(row: { authProfileOverride?: string } | null | undefined): {
  chatAccount?: string;
} {
  const held = row?.authProfileOverride?.trim();
  return held ? { chatAccount: lookupMigratedProfile(held) ?? held } : {};
}

export function chatRoutingContext(params: {
  sessionKey: string;
  /** The agent the caller names; the session key's agent otherwise. */
  agentId?: string;
  /** The chat's stored row, when it exists yet. */
  entry?: { subagentRoutingScope?: string; authProfileOverride?: string } & SessionRowPoolFields;
  /** Explicit project ID override when already resolved by the caller. */
  projectId?: string;
}): RoutingContext {
  const { sessionKey } = params;
  const scope = params.entry?.subagentRoutingScope?.trim();
  const projectId = params.projectId?.trim() || readSessionProjectId(sessionKey);
  return {
    agentId: params.agentId ?? resolveAgentIdFromSessionKey(sessionKey),
    sessionId: sessionKey,
    messageChannel: INTERNAL_MESSAGE_CHANNEL,
    ...deriveRoutingContextFromSessionKey(sessionKey),
    ...(scope ? { scope } : {}),
    ...sessionRowRoutingPoolInput(params.entry),
    ...sessionRowAccountInput(params.entry),
    ...(projectId ? { projectId } : {}),
  };
}
