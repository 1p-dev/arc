import { loadConfig } from "../../config/config.js";
import { isReservedEngramSession } from "../../gateway/server-methods/reserved-engram-session.js";
import { resolveSessionStoreKey } from "../../gateway/session-utils.lookup.js";
import { ChatPictureError, noSuchChat } from "../../sidebar/chat-picture.js";
import { callerIsJailed } from "../../workspaces/tools/shared.js";
import { currentTurnUseScope } from "../turn-use-scope.js";
import type { ChatPictureFileCaller } from "./chat-picture-file.js";
import { isOutsideTurnForGate } from "./policy/outside-turn-gate.js";
import {
  createAgentToAgentPolicy,
  createSessionVisibilityGuard,
  resolveSandboxedSessionToolContext,
  resolveSessionToolsVisibility,
} from "./sessions-access.js";
import { resolveInternalSessionKey } from "./sessions-resolution.js";

/** Who asks. `sessionKey` is the key of the chat the agent is in, as its row has it. */
export type ChatPictureCaller = Omit<ChatPictureFileCaller, "agentId"> & { agentId?: string };

/**
 * The key of the chat whose picture an agent may set: the one it named, or its
 * own. Another chat has to be one that `sessions_list` would show it, by that
 * tool's own guard. A chat it may not see is refused in the words for one that
 * does not exist, so a refusal says nothing about it.
 */
export async function resolveChatPictureTarget(named: string | undefined, caller: ChatPictureCaller): Promise<string> {
  const { sessionKey: ownKey, runId } = caller;
  if (!named) {
    return ownKey;
  }
  const cfg = caller.config ?? loadConfig();
  const { mainKey, alias, mainSessionKey } = resolveSandboxedSessionToolContext({ cfg, agentSessionKey: ownKey });
  const target = resolveSessionStoreKey({
    cfg,
    sessionKey: resolveInternalSessionKey({
      key: named,
      alias,
      mainKey,
      requesterInternalKey: ownKey,
      mainTargetKey: mainSessionKey,
    }),
  });
  if (target === ownKey) {
    return ownKey;
  }
  if (
    caller.sandboxed === true ||
    callerIsJailed({ agentId: caller.agentId, sessionKey: ownKey }) ||
    isOutsideTurnForGate({ runId, useContext: currentTurnUseScope() })
  ) {
    throw new ChatPictureError("You can't set another chat's picture in this turn.");
  }
  const guard = await createSessionVisibilityGuard({
    action: "list",
    requesterSessionKey: ownKey,
    visibility: resolveSessionToolsVisibility(cfg),
    a2aPolicy: createAgentToAgentPolicy(cfg),
  });
  // The memory agent's own chats are read-only here, as they are for a person.
  if (!guard.check(target).allowed || isReservedEngramSession({ sessionKey: target, config: cfg })) {
    throw noSuchChat();
  }
  return target;
}
