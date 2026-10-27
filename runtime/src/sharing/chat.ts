/**
 * The member's share chat (D11): an ordinary chat of the agent that took the
 * share, made through the ordinary creation path and titled with the share's
 * name before any entry is written in it, so the first notice lands in a chat
 * the person can already see by name.
 *
 * The ordinary path for a chat an external party brings into being is two
 * steps, as an A2A hosted conversation (`a2a/conversation/local-chat.ts`) and a
 * stranger's telephone call (`voice/telephony/chat.ts`) take them: the
 * catalogue row first (`recordExternalUserActivity`), then the store entry and
 * transcript bound to it (`ensureSessionInputTarget`, which requires that row
 * and rolls its own write back when the binding fails). Without the row the
 * binding answered "chat catalogue row disappeared before binding", the first
 * roster's join threw, and no member could ever join (the second live journey,
 * F3, engram/inbox/2026-10-26-sharing-live-journey-2.md).
 */

import { getChat, recordExternalUserActivity } from "../chat-catalog/store.js";
import { loadConfig } from "../config/config.js";
import { SessionStore } from "../config/sessions/session-store.js";
import { ensureSessionInputTarget } from "../gateway/session-input-target.js";
import { resolveGatewaySessionStoreTarget } from "../gateway/session-utils.lookup.js";
import { buildDashboardSessionKey } from "../sessions/dashboard-session-key.js";
import { parseAgentSessionKey } from "../sessions/session-key-utils.js";
import { isShareChatPaused } from "./chat-paused.js";

export type ShareChatDeps = {
  recordExternalUserActivity: (params: { sessionKey: string; agentId: string }) => Promise<unknown>;
  ensureTarget: (sessionKey: string) => Promise<{ sessionKey: string }>;
  setTitle: (sessionKey: string, title: string) => Promise<void>;
};

const DEFAULT_DEPS: ShareChatDeps = {
  recordExternalUserActivity: (params) => recordExternalUserActivity(params),
  ensureTarget: (sessionKey) => ensureSessionInputTarget({ sessionKey }),
  setTitle: async (sessionKey, title) => {
    const target = resolveGatewaySessionStoreTarget({ cfg: loadConfig(), key: sessionKey, scanLegacyKeys: false });
    await SessionStore.setTitle(target.storePath, target.canonicalKey, title, "system");
  },
};

/** Make the chat (its catalogue row, then its entry) and title it; answers its key. */
export async function createMemberShareChat(
  params: { agentId: string; title: string },
  deps: Partial<ShareChatDeps> = {},
): Promise<string> {
  const resolved: ShareChatDeps = { ...DEFAULT_DEPS, ...deps };
  const sessionKey = buildDashboardSessionKey(params.agentId);
  await resolved.recordExternalUserActivity({ sessionKey, agentId: params.agentId });
  const ensured = await resolved.ensureTarget(sessionKey);
  const title = params.title.trim() || "Shared";
  await resolved.setTitle(ensured.sessionKey, title);
  return ensured.sessionKey;
}

export type AskingChatDeps = {
  chatExists: (sessionKey: string) => boolean;
  chatPaused: (sessionKey: string) => boolean;
};

const ASKING_CHAT_DEPS: AskingChatDeps = {
  chatExists: (sessionKey) => getChat(sessionKey) !== null,
  chatPaused: isShareChatPaused,
};

/**
 * The chat a member's share binds to when it joins (operator, 2026-10-27: "i
 * would have expected the shared tabs to just open in the chat i was working
 * on"): the chat the ask came from, when it is a chat of the agent that took
 * the share, it still exists and it is not in Trash. It keeps its own title,
 * and it can hold several shares, as an owner's chat can. Otherwise, as for an
 * ask from the Sharing page, which comes from no chat, a new chat of that
 * agent titled with the share's name (D11 as amended).
 */
export async function memberShareChatFor(
  params: { agentId: string; title: string; askedFromSessionKey: string | null },
  deps: { asking?: Partial<AskingChatDeps>; create?: Partial<ShareChatDeps> } = {},
): Promise<{ sessionKey: string; created: boolean }> {
  const asking = { ...ASKING_CHAT_DEPS, ...deps.asking };
  const asked = params.askedFromSessionKey?.trim() ?? "";
  if (
    asked &&
    parseAgentSessionKey(asked)?.agentId === params.agentId.trim().toLowerCase() &&
    asking.chatExists(asked) &&
    !asking.chatPaused(asked)
  ) {
    return { sessionKey: asked, created: false };
  }
  return {
    sessionKey: await createMemberShareChat({ agentId: params.agentId, title: params.title }, deps.create),
    created: true,
  };
}
