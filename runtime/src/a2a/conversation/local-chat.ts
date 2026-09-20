/**
 * The chat a hosted conversation lands in, brought into being before anything
 * is queued for it.
 *
 * An importer opens a conversation with an agent this instance published, and
 * at that moment the chat does not exist: the grant knows the agent, the
 * session store does not. The durable input queue refuses a target with no
 * session record ("target chat does not exist"), and the ingress read that
 * refusal as the chat having been DELETED -- so the first message of every
 * conversation this instance hosted marked that conversation permanently dead
 * on arrival.
 *
 * REUSED, NOT INVENTED. This is the same two steps a stranger's telephone call
 * already takes (`voice/telephony/chat.ts`), for the same reason: an external
 * sender's chat is a catalogue row first (`recordExternalUserActivity`), then
 * the store entry and transcript bound to it (`ensureSessionInputTarget`, which
 * requires that row, proves the catalogue identity and rolls its own write back
 * if the binding fails). `ensureSessionInputTarget` is the gateway's function
 * rather than the plugin runtime's `ensureTarget`: the admin gate sits on the
 * runtime BINDING (`gateway/session-input-runtime.ts`), which exists to stop a
 * plugin caller minting chats on an operator's behalf. This is core, admitting
 * a conversation an approved grant already authorises, and it holds no operator
 * client to be gated against.
 *
 * THE PROJECT IS THE PUBLISHER'S, NEVER THE CALLER'S. `docs/access.md` keeps
 * each remote conversation scoped to its connection, agent and LOCAL project,
 * and `docs/architecture.md` says the publishing side selects the approved
 * local scope. The project id therefore comes from this instance's own record
 * of what it published; nothing reads one off the wire. With none chosen the
 * chat lands where any new chat lands, which is truthful rather than invented.
 *
 * ONLY ON ADMISSION. The return path never calls this: `ingress.ts` looks a
 * conversation up and creates nothing, because `docs/conversations.md` requires
 * an unknown context arriving that way to fail closed. A chat is created where
 * a conversation is, which is the one place that has already checked the grant,
 * its direction and whether the conversation had ended.
 *
 * THE IMPORTER'S SIDE IS THE SAME TWO STEPS AND A DIFFERENT AUTHORITY, which is
 * why there are two functions below rather than a flag. A chat with an IMPORTED
 * agent is refused by `ensureSessionInputTarget`, correctly: no local session
 * authority can start an agent that runs somewhere else. It is still a chat a
 * person has, so its record is created through
 * `ensureImportedAgentSessionRecord`, which creates and starts nothing. The
 * first message reaching the peer is what proves that distinction is real:
 * without it `chat.send` answered `session input target unknown agent id` and
 * the whole direct-chat feature was unreachable.
 */

import { recordExternalUserActivity } from "../../chat-catalog/store.js";
import { ensureImportedAgentSessionRecord, ensureSessionInputTarget } from "../../gateway/session-input-target.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import { assignInitialSessionProject } from "../../sessions/session-project-change.js";

export type EnsureA2aLocalChatDeps = {
  loadSessionEntry: typeof loadSessionEntry;
  recordExternalUserActivity: typeof recordExternalUserActivity;
  ensureSessionInputTarget: typeof ensureSessionInputTarget;
  assignInitialSessionProject: typeof assignInitialSessionProject;
};

const DEFAULT_DEPS: EnsureA2aLocalChatDeps = {
  loadSessionEntry,
  recordExternalUserActivity,
  ensureSessionInputTarget,
  assignInitialSessionProject,
};

/**
 * The chat on the IMPORTER's side, where a person talks to an agent that runs
 * elsewhere.
 *
 * Same shape as the hosted one and a different creator; see the header for why
 * the authority differs. Idempotent, so a chat a person already opened in the
 * UI is found rather than remade.
 */
export async function ensureA2aImportedChat(
  params: { sessionKey: string; agentId: string; projectId?: string },
  deps: Partial<EnsureA2aLocalChatDeps> = {},
): Promise<EnsureA2aLocalChatResult> {
  return await ensureA2aLocalChat(params, { ...deps, ensureSessionInputTarget: ensureImportedAgentSessionRecord });
}

export type EnsureA2aLocalChatResult = { created: boolean; sessionId?: string };

/**
 * Make sure the conversation's local chat exists. Says whether it made it.
 *
 * Idempotent, because admission is: a retried first message finds the chat and
 * writes nothing. A project is stamped only on a chat this call created, so a
 * later message can never move a conversation somebody has since filed
 * elsewhere.
 */
export async function ensureA2aLocalChat(
  params: { sessionKey: string; agentId: string; projectId?: string },
  deps: Partial<EnsureA2aLocalChatDeps> = {},
): Promise<EnsureA2aLocalChatResult> {
  const resolved: EnsureA2aLocalChatDeps = { ...DEFAULT_DEPS, ...deps };
  const existing = resolved.loadSessionEntry(params.sessionKey).entry?.sessionId?.trim();
  if (existing) {
    return { created: false, sessionId: existing };
  }
  await resolved.recordExternalUserActivity({ sessionKey: params.sessionKey, agentId: params.agentId });
  const target = await resolved.ensureSessionInputTarget({ sessionKey: params.sessionKey });
  if (params.projectId?.trim()) {
    await resolved.assignInitialSessionProject(target.sessionKey, params.projectId.trim());
  }
  return { created: true, sessionId: target.sessionId };
}
