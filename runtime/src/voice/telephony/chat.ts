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
 * is queued for it and its calls pay from that project's pool. A line with no project leaves it in Default.
 *
 * A call is answered whatever happens to the project, as it was before lines kept one. A line whose project has since
 * been deleted (deletion re-homes chats and links to Default but leaves the line's stored id, and the vault back-fill
 * can copy a deleted one) counts as a line with no project. If the project store cannot be read, the chat is left
 * unfiled. Either way the call is answered on Default and a log line says why.
 */
import { recordExternalUserActivity } from "../../chat-catalog/store.js";
import { mutateSessionStoreEntry } from "../../config/sessions/store.js";
import { ensureSessionInputTarget } from "../../gateway/session-input-target.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { fileStarterSession } from "../../projects/starter-session-project.js";
import { getProject } from "../../projects/store.js";
import { isVoiceSessionKey } from "../../sessions/session-key-utils.js";

const log = createSubsystemLogger("phone-lines");

async function defaultStampTelephonyOrigin(sessionKey: string): Promise<void> {
  const loaded = loadSessionEntry(sessionKey);
  if (!loaded.storePath) {
    return;
  }
  await mutateSessionStoreEntry({
    storePath: loaded.storePath,
    sessionKey: loaded.canonicalKey,
    mutate: (existing) => {
      if (!existing || existing.messageOrigin !== undefined) {
        return undefined;
      }
      return { ...existing, messageOrigin: "phone" };
    },
  });
}

export type EnsureTelephonyChatDeps = {
  loadSessionEntry: typeof loadSessionEntry;
  recordExternalUserActivity: typeof recordExternalUserActivity;
  ensureSessionInputTarget: typeof ensureSessionInputTarget;
  fileStarterSession: typeof fileStarterSession;
  getProject: (projectId: string) => unknown;
  stampTelephonyOrigin: (sessionKey: string) => Promise<void>;
};

const DEFAULT_DEPS: EnsureTelephonyChatDeps = {
  loadSessionEntry,
  recordExternalUserActivity,
  ensureSessionInputTarget,
  fileStarterSession,
  getProject,
  stampTelephonyOrigin: defaultStampTelephonyOrigin,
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
  fileCallChat(params.sessionKey, params.projectId?.trim(), resolved);
  const target = await resolved.ensureSessionInputTarget({ sessionKey: params.sessionKey });
  // Record the telephony origin only on brand-new per-call `:voice:` rows so ended or post-restart phone calls never
  // lose `"phone"` — never on `agent:<id>:main` or a bound dashboard chat, whose row origin is immutable.
  if (isVoiceSessionKey(target.sessionKey)) {
    await resolved.stampTelephonyOrigin(target.sessionKey);
  }
  return { created: true, sessionId: target.sessionId };
}

/** File the call's chat under the line's project, or leave it in Default with a log line when that cannot be done. */
function fileCallChat(sessionKey: string, projectId: string | undefined, deps: EnsureTelephonyChatDeps): void {
  if (!projectId) {
    return;
  }
  try {
    if (!deps.getProject(projectId)) {
      log.warn(`evt=telephony.line-project-missing session=${sessionKey} project=${projectId} fallback=default`);
      return;
    }
    deps.fileStarterSession({ sessionKey, projectId });
  } catch (error: unknown) {
    log.warn(
      `evt=telephony.line-project-unreadable session=${sessionKey} project=${projectId} fallback=default error=${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
