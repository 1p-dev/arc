/**
 * The chat a telephone call lands in, brought into being before anything is
 * written to it or queued for it.
 *
 * A stranger's call gets a chat of its own, and at the first turn that chat
 * does not exist: the registry knows the call, the session store does not.
 * The in-lane writer refuses to fabricate a conversation for a stray entry
 * (`appendSystemEntry`: "session id not resolved"), so the call-started
 * marker was silently never written for such a call, and the session-input
 * queue refuses a target with no entry ("target chat does not exist"). The
 * caller is an external sender, and the platform's way to give an external
 * sender a chat is the catalogue row first (`recordExternalUserActivity`,
 * the same call the agent method makes for an external_user turn), then the
 * store entry and transcript bound to it (`ensureSessionInputTarget`, which
 * requires that row). A chat that already exists, the operator's main chat
 * for a call from their own number, is left exactly as it is.
 *
 * A new chat is filed under the line's project between those two steps, so it is in its project before any turn
 * is queued for it and its calls pay from that project's pool. A line with no project leaves it in Default. If the
 * project cannot be read the chat is not bound at all: the turn queue refuses a target with no entry, so the call
 * never runs on another pool.
 */
import { recordExternalUserActivity } from "../../chat-catalog/store.js";
import { ensureSessionInputTarget } from "../../gateway/session-input-target.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import { fileStarterSession } from "../../projects/starter-session-project.js";

export type EnsureTelephonyChatDeps = {
  loadSessionEntry: typeof loadSessionEntry;
  recordExternalUserActivity: typeof recordExternalUserActivity;
  ensureSessionInputTarget: typeof ensureSessionInputTarget;
  fileStarterSession: typeof fileStarterSession;
};

const DEFAULT_DEPS: EnsureTelephonyChatDeps = {
  loadSessionEntry,
  recordExternalUserActivity,
  ensureSessionInputTarget,
  fileStarterSession,
};

/** Make sure the call's chat exists. Returns whether this call created it. */
export async function ensureTelephonyChat(
  params: { sessionKey: string; agentId: string; projectId?: string },
  deps: Partial<EnsureTelephonyChatDeps> = {},
): Promise<{ created: boolean; sessionId?: string }> {
  const resolved: EnsureTelephonyChatDeps = { ...DEFAULT_DEPS, ...deps };
  const existing = resolved.loadSessionEntry(params.sessionKey).entry?.sessionId?.trim();
  if (existing) {
    return { created: false, sessionId: existing };
  }
  await resolved.recordExternalUserActivity({ sessionKey: params.sessionKey, agentId: params.agentId });
  resolved.fileStarterSession({
    sessionKey: params.sessionKey,
    ...(params.projectId ? { projectId: params.projectId } : {}),
  });
  const target = await resolved.ensureSessionInputTarget({ sessionKey: params.sessionKey });
  return { created: true, sessionId: target.sessionId };
}
