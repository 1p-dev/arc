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
 * sender a chat is the catalogue row first (`recordExternalUserActivityAsync`,
 * the same call the agent method makes for an external_user turn), then the
 * store entry and transcript bound to it (`ensureSessionInputTarget`, which
 * requires that row). A chat that already exists, the operator's main chat
 * for a call from their own number, is left exactly as it is.
 */
import { recordExternalUserActivityAsync } from "../../chat-catalog/store.js";
import { ensureSessionInputTarget } from "../../gateway/session-input-target.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";

export type EnsureTelephonyChatDeps = {
  loadSessionEntry: typeof loadSessionEntry;
  recordExternalUserActivityAsync: typeof recordExternalUserActivityAsync;
  ensureSessionInputTarget: typeof ensureSessionInputTarget;
};

const DEFAULT_DEPS: EnsureTelephonyChatDeps = {
  loadSessionEntry,
  recordExternalUserActivityAsync,
  ensureSessionInputTarget,
};

/** Make sure the call's chat exists. Returns whether this call created it. */
export async function ensureTelephonyChat(
  params: { sessionKey: string; agentId: string },
  deps: Partial<EnsureTelephonyChatDeps> = {},
): Promise<{ created: boolean; sessionId?: string }> {
  const resolved: EnsureTelephonyChatDeps = { ...DEFAULT_DEPS, ...deps };
  const existing = resolved.loadSessionEntry(params.sessionKey).entry?.sessionId?.trim();
  if (existing) {
    return { created: false, sessionId: existing };
  }
  await resolved.recordExternalUserActivityAsync({ sessionKey: params.sessionKey, agentId: params.agentId });
  const target = await resolved.ensureSessionInputTarget({ sessionKey: params.sessionKey });
  return { created: true, sessionId: target.sessionId };
}
