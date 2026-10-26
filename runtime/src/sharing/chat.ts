/**
 * The member's share chat (D11): an ordinary chat of the agent that took the
 * share, made through the ordinary creation path and titled with the share's
 * name before any entry is written in it, so the first notice lands in a chat
 * the person can already see by name.
 */

import { loadConfig } from "../config/config.js";
import { SessionStore } from "../config/sessions/session-store.js";
import { ensureSessionInputTarget } from "../gateway/session-input-target.js";
import { resolveGatewaySessionStoreTarget } from "../gateway/session-utils.lookup.js";
import { buildDashboardSessionKey } from "../sessions/dashboard-session-key.js";

export type ShareChatDeps = {
  ensureTarget: (sessionKey: string) => Promise<{ sessionKey: string }>;
  setTitle: (sessionKey: string, title: string) => Promise<void>;
};

const DEFAULT_DEPS: ShareChatDeps = {
  ensureTarget: (sessionKey) => ensureSessionInputTarget({ sessionKey }),
  setTitle: async (sessionKey, title) => {
    const target = resolveGatewaySessionStoreTarget({ cfg: loadConfig(), key: sessionKey, scanLegacyKeys: false });
    await SessionStore.setTitle(target.storePath, target.canonicalKey, title, "system");
  },
};

/** Make the chat and title it; answers its key. */
export async function createMemberShareChat(
  params: { agentId: string; title: string },
  deps: ShareChatDeps = DEFAULT_DEPS,
): Promise<string> {
  const ensured = await deps.ensureTarget(buildDashboardSessionKey(params.agentId));
  const title = params.title.trim() || "Shared";
  await deps.setTitle(ensured.sessionKey, title);
  return ensured.sessionKey;
}
