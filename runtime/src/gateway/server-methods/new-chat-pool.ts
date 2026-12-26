import { UNREADABLE_ACCOUNT_POOL_ID } from "../../agents/routing/pools-store.js";
import { payingPoolIdOf } from "../../agents/routing/session-pool-rule.js";
/**
 * The account pool work for a web chat that has not started pays from. The page has the chat's key from the start, and
 * nothing is stored under it before the first message, so the page sends what the chat will start with: the pool picked
 * for it and the project it will be filed under. The answer is the one the stored chat would get, by the same rule
 * (`resolveSessionPoolScope`): the picked pool, else the agent's, the project's, then Default Pool.
 */
import { resolveSessionPoolScope, resolveTurnPoolIdOfSession } from "../../agents/routing/session-pool-scope.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { SessionStore } from "../../config/sessions.js";
import { resolveStorePath } from "../../config/sessions/paths.js";
import { readSessionProjectId } from "../../projects/pool-read.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { isOwnerConnectionForPoolPick } from "./pool-override-caller.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

/** Whether the store says, for certain, that no chat has this key: a store that cannot be read is no such answer. */
function isChatNotStored(sessionKey: string, agentId: string, config: PlayerOneConfig): boolean {
  try {
    const storePath = resolveStorePath(config.session?.store, { agentId });
    return SessionStore.getStrict(storePath, sessionKey).state === "missing";
  } catch {
    return false;
  }
}

/**
 * The pool id for that work, or undefined when the page's word does not count and the caller reads the session as
 * before: nothing was sent, the connection is not the owner's own (`isOwnerConnectionForPoolPick`, the rule for the pool
 * a first message carries), or the chat is stored and has its own answer.
 */
export function resolveNewChatPoolId(params: {
  client: GatewayRequestHandlerOptions["client"];
  sessionKey: string | undefined;
  poolId: string | undefined;
  projectId: string | undefined;
  config: PlayerOneConfig;
}): string | undefined {
  const { client, sessionKey, poolId, projectId, config } = params;
  if (!sessionKey || (!poolId && !projectId) || !isOwnerConnectionForPoolPick(client)) {
    return undefined;
  }
  const agentId = resolveAgentIdFromSessionKey(sessionKey);
  if (!isChatNotStored(sessionKey, agentId, config)) {
    return undefined;
  }
  // The chat can be filed in its project a moment before its first message: that record wins over the page's.
  return poolOfNewChat({ agentId, poolId, projectId: readSessionProjectId(sessionKey) ?? projectId, config });
}

/**
 * The pool of the chat a live call opens, for a call that names no chat: what the chat will pay from once it is stored.
 * The voice accounts are chosen before that, so without this they would be chosen on Default Pool. The picked pool
 * counts from the owner's own connection only; the project counts from any, since the call files its chat there.
 * `sessionKey` is the chat's key when the call's id already gives it: a chat stored under it has its own answer.
 */
export function resolveNewCallPoolId(params: {
  client: GatewayRequestHandlerOptions["client"];
  agentId: string;
  sessionKey?: string;
  poolId: string | undefined;
  projectId: string | undefined;
  config: PlayerOneConfig;
}): string | undefined {
  const { client, agentId, sessionKey, poolId, projectId, config } = params;
  if (sessionKey && !isChatNotStored(sessionKey, agentId, config)) {
    return resolveTurnPoolIdOfSession({ sessionKey, agentId, config });
  }
  return poolOfNewChat({
    agentId,
    poolId: isOwnerConnectionForPoolPick(client) ? poolId : undefined,
    // A call's start files its chat in the project before the chat is stored, so a reconnect that names only the call
    // finds the project here: that record wins over the request's.
    projectId: (sessionKey ? readSessionProjectId(sessionKey) : undefined) ?? projectId,
    config,
  });
}

/** The pool a chat not stored yet will pay from: the one picked for it, else its agent's or its project's. */
function poolOfNewChat(params: {
  agentId: string;
  poolId: string | undefined;
  projectId: string | undefined;
  config: PlayerOneConfig;
}): string {
  const { agentId, poolId, projectId, config } = params;
  try {
    const { resolved } = resolveSessionPoolScope({
      agentId,
      config,
      ...(poolId ? { poolId } : {}),
      ...(projectId ? { projectId } : {}),
    });
    return payingPoolIdOf(resolved);
  } catch {
    return UNREADABLE_ACCOUNT_POOL_ID;
  }
}

/**
 * The pool that pays for work done on a message before its pick is on the chat's row (a recording's transcription):
 * the pool picked with the message, or the chat's own without its pick when the message clears it. Undefined when the
 * message names no pool, and the chat's row answers. The caller has already held the pick to the sender's rights.
 */
export function resolvePickedPoolId(params: {
  picked: string | null | undefined;
  sessionKey: string | undefined;
  agentId: string;
  config: PlayerOneConfig;
}): string | undefined {
  const { picked, sessionKey, agentId, config } = params;
  if (picked === undefined) {
    return undefined;
  }
  try {
    const projectId = sessionKey ? readSessionProjectId(sessionKey) : undefined;
    const { resolved } = resolveSessionPoolScope({
      agentId,
      config,
      ...(picked ? { poolId: picked } : {}),
      ...(projectId ? { projectId } : {}),
    });
    return payingPoolIdOf(resolved);
  } catch {
    return UNREADABLE_ACCOUNT_POOL_ID;
  }
}
