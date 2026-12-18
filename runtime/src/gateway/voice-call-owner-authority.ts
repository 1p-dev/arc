/**
 * A call the operator starts from their own chat runs as the owner (Frank, 2026-11-16).
 *
 * The turns of a call do not all come through the operator's connection. On a chained call
 * the voice-bot's turns do, so they run as the owner and stamp the chat. On a realtime call
 * the agent never takes a turn of its own: `ask_agent`'s requests, and a teammate's result
 * that wakes the agent mid-call, run on the runtime's own write-scoped client, which carries
 * no authority, so in a chat the operator had never typed in they ran without the owner-only
 * tools (Wanda's call on mai: "context_search attach refused: connections=owner_only", so
 * the agent could not read the mailbox it was asked to).
 *
 * The operator starting the call is the operator's own act on an owner-bearing connection,
 * as a message they type is, so it mints the chat's owner stamp the same way
 * (`agents/session-owner-authority.ts`): only the connection arm, never a write-scoped
 * caller, and never in a chat another installation opened, where a guest writes too. Every
 * turn of the call, and every platform re-entry into the chat after it, then resolves
 * through the stamp as it does in a chat the operator typed in. A chat whose row does not
 * exist yet is left alone (`stampSessionOwnerAuthority`); the caller stamps after the
 * call's chat is made.
 */
import { isA2aHostedChat } from "../a2a/conversation/admission.js";
import { stampSessionOwnerAuthority } from "../agents/command/session-store.js";
import { resolveAgentLocalResourcePrincipal } from "../agents/policy/local-resource-principal.js";
import { resolveSessionOwnerAuthority, shouldStampSessionOwnerAuthority } from "../agents/session-owner-authority.js";
import { mutateSessionStoreEntry } from "../config/sessions/store.js";
import type { MessageOrigin } from "../sessions/message-origin.js";
import { isVoiceSessionKey, parseAgentSessionKey } from "../sessions/session-key-utils.js";
import { TELEPHONY_TRANSPORT } from "../voice/telephony/transport.js";
import { loadSessionEntry } from "./session-utils.js";

export type CallOwnerAuthorityDeps = {
  isHostedChat: (sessionKey: string) => boolean | Promise<boolean>;
  storePathFor: (sessionKey: string) => string | undefined;
  stamp: (params: { storePath: string; sessionKey: string }) => Promise<boolean>;
};

const DEFAULT_DEPS: CallOwnerAuthorityDeps = {
  isHostedChat: isA2aHostedChat,
  storePathFor: (sessionKey) => loadSessionEntry(sessionKey).storePath,
  stamp: stampSessionOwnerAuthority,
};

/**
 * Stamps the call's chat with the owner's authority when the connection that started the
 * call carries it. Returns whether this call wrote the stamp; a failure is the caller's to
 * log and never stops the call.
 */
export async function stampCallOwnerAuthority(
  params: { sessionKey: string; scopes: readonly string[] | null | undefined },
  deps: CallOwnerAuthorityDeps = DEFAULT_DEPS,
): Promise<boolean> {
  const authority = resolveSessionOwnerAuthority({ connection: { scopes: params.scopes } });
  if (!shouldStampSessionOwnerAuthority(authority)) {
    return false;
  }
  if (await deps.isHostedChat(params.sessionKey)) {
    return false;
  }
  const storePath = deps.storePathFor(params.sessionKey);
  if (!storePath) {
    return false;
  }
  return await deps.stamp({ storePath, sessionKey: params.sessionKey });
}

export type VoiceSessionOriginDeps = {
  isHostedChat: (sessionKey: string) => boolean | Promise<boolean>;
  isLocalAgent: (agentId: string) => boolean;
  storePathFor: (sessionKey: string) => string | undefined;
  stampOrigin: (params: { storePath: string; sessionKey: string; origin: MessageOrigin }) => Promise<boolean>;
};

async function defaultStampSessionMessageOrigin(params: {
  storePath: string;
  sessionKey: string;
  origin: MessageOrigin;
}): Promise<boolean> {
  let stamped = false;
  await mutateSessionStoreEntry({
    storePath: params.storePath,
    sessionKey: params.sessionKey,
    mutate: (existing) => {
      if (!existing || existing.messageOrigin !== undefined || existing.operatorDeviceDenial) {
        return undefined;
      }
      stamped = true;
      return { ...existing, messageOrigin: params.origin };
    },
  });
  return stamped;
}

const DEFAULT_ORIGIN_DEPS: VoiceSessionOriginDeps = {
  isHostedChat: isA2aHostedChat,
  isLocalAgent: (agentId) => resolveAgentLocalResourcePrincipal(agentId) === "local",
  storePathFor: (sessionKey) => loadSessionEntry(sessionKey).storePath,
  stampOrigin: defaultStampSessionMessageOrigin,
};

/** Whether a session row already exists on disk for `sessionKey` before a voice call primes it. */
export function hasExistingVoiceSessionRow(sessionKey: string): boolean {
  return Boolean(loadSessionEntry(sessionKey).entry?.sessionId?.trim());
}

/**
 * Stamps `messageOrigin` on a brand-new non-telephony `:voice:` session row so ended or post-restart browser voice
 * chats keep their starter's origin (`"operator"` or `"api"`) without upgrading any preexisting row (such as a legacy
 * ended phone call). Never stamps `"operator"` on hosted or non-local sessions.
 */
export async function stampVoiceSessionOrigin(
  params: {
    sessionKey: string;
    origin: MessageOrigin;
    isNewRow: boolean;
    transport?: string;
  },
  deps: VoiceSessionOriginDeps = DEFAULT_ORIGIN_DEPS,
): Promise<boolean> {
  if (!params.isNewRow || !isVoiceSessionKey(params.sessionKey) || params.transport === TELEPHONY_TRANSPORT) {
    return false;
  }
  const agentId = parseAgentSessionKey(params.sessionKey)?.agentId;
  if (!agentId) {
    return false;
  }
  const effectiveOrigin: MessageOrigin =
    params.origin === "operator" && deps.isLocalAgent(agentId) && !(await deps.isHostedChat(params.sessionKey))
      ? "operator"
      : params.origin === "operator"
        ? "api"
        : params.origin;
  const storePath = deps.storePathFor(params.sessionKey);
  if (!storePath) {
    return false;
  }
  return await deps.stampOrigin({ storePath, sessionKey: params.sessionKey, origin: effectiveOrigin });
}
