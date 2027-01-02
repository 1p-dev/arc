/**
 * The session half of the inside rule (`insideTurnDrives`, `operator-devices.ts`): whether a session may use what the
 * rule guards, apart from its turn, and whether a turn of it may pass an inside origin on to other work. Its own module
 * so the embedded run can mark the turn it holds (`pi-embedded-runner/run.ts`) without loading the device decider.
 */

import { resolveA2aHostedTurn } from "../../../a2a/conversation/hosted-turn.js";
import { ownerSetupSteps } from "../../../auto-reply/owner-setup-steps.js";
import { channelCanAnswerAsOperator } from "../../../channels/operator/inbound-authority.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import { isHarnessChat } from "../../../gateway/harness-chat-ownership.js";
import { resolveAgentIdFromSessionKey } from "../../../routing/session-key.js";
import { type ExternalDirectChat, externalDirectChatOf } from "../../../sessions/external-direct-chat.js";
import type { TurnOrigin } from "../../../sessions/message-origin.js";
import { resolveRootSessionKey } from "../../../sessions/root-session-key.js";
import {
  deriveSessionChatType,
  isA2aSessionKeyShape,
  isAcpSessionKey,
  isSoftwareSessionKey,
  isSubagentSessionKey,
  isVoiceCallExtensionSessionKey,
} from "../../../sessions/session-key-utils.js";

export { isVoiceCallExtensionSessionKey };
import {
  readSessionLeadKey,
  readSessionRow,
  readSessionSharedChat,
  sharedChatOfSessionRow,
} from "../../../sessions/session-origin.js";
import { resolveGlobalSingleton } from "../../../shared/global-singleton.js";
import { resolveAgentLocalResourcePrincipal } from "../../policy/local-resource-principal.js";

/** Is this chat, or the chat a helper was started from, hosted for somebody else? */
export function chatIsHosted(turn: { sessionKey?: string | null; spawnedBy?: string | null }): boolean {
  const sessionKey = turn.sessionKey?.trim();
  if (sessionKey && resolveA2aHostedTurn(sessionKey)) {
    return true;
  }
  const spawnedBy = turn.spawnedBy?.trim();
  if (spawnedBy && resolveA2aHostedTurn(spawnedBy)) {
    return true;
  }
  if (sessionKey && isSubagentSessionKey(sessionKey)) {
    const root = resolveRootSessionKey(sessionKey);
    return Boolean(root && root !== sessionKey && resolveA2aHostedTurn(root));
  }
  return false;
}

/** A key that names a group or channel chat (`deriveSessionChatType`). */
export function isSharedChatKey(sessionKey: string): boolean {
  const chatType = deriveSessionChatType(sessionKey);
  return chatType === "group" || chatType === "channel";
}

/**
 * Whether a channel's direct chat is with the operator, by that channel's owner list. It needs the channel plugins
 * loaded, so the gateway registers it as it starts (`registerChannelChatOwnerCheck`); until then every external direct
 * chat counts as a contact's.
 */
type ChannelChatOwnerCheck = (chat: ExternalDirectChat) => boolean;
let channelChatOwnerCheck: ChannelChatOwnerCheck | undefined;

/** Registered once by the gateway, with the channel plugins loaded (`gateway/server.impl.ts`). */
export function registerChannelChatOwnerCheck(check: ChannelChatOwnerCheck): void {
  channelChatOwnerCheck = check;
}

/**
 * A contact's own chat: an external channel's direct chat whose peer is not the operator by the channel's owner list.
 * Its turns never drive harnesses or the paired computer, even one the operator writes from the dashboard: the chat
 * is the contact's, and their words are in its context (Frank's rule, 24 Nov 2026: outside carries through).
 */
export function isContactsChat(sessionKey: string): boolean {
  const chat = externalDirectChatOf(sessionKey);
  if (!chat) {
    return false;
  }
  return channelChatOwnerCheck?.(chat) !== true;
}

/**
 * Whether a chat's stored owner mark (`SessionEntry.ownerAuthority`) counts for a turn or a pin there. It does in the
 * operator's own chats. It does not where other people write: a group or channel chat, by the key or by the row; a
 * direct chat, unless its channel's owner list says the peer is the operator (a channel that isn't loaded cannot say
 * so) or it is a coding harness's chat with an agent; a phone call's chat; one another instance opened. There a turn
 * is the owner's only by what carries that turn, which for the owner's own message that waited in the queue is the
 * gateway's stamp on its row (`ownersQueuedMessage`, `isOperatorQueuedMessage`). The mark itself stays on the row. A
 * check that fails says no.
 */
export function storedOwnerMarkCounts(
  sessionKey: string,
  entry: Pick<SessionEntry, "ownerAuthority" | "chatType" | "origin" | "messageOrigin"> | undefined,
  turn?: { ownersQueuedMessage?: boolean },
): boolean {
  if (entry?.ownerAuthority !== true || isA2aSessionKeyShape(sessionKey)) {
    return false;
  }
  if (turn?.ownersQueuedMessage === true) {
    return true;
  }
  try {
    if (
      isSharedChatKey(sessionKey) ||
      sharedChatOfSessionRow(entry) ||
      isVoiceCallExtensionSessionKey(sessionKey) ||
      entry.messageOrigin === "phone"
    ) {
      return false;
    }
    return (
      deriveSessionChatType(sessionKey) !== "direct" ||
      isHarnessChat({ sessionKey, startedBy: undefined }) ||
      (externalDirectChatOf(sessionKey) !== undefined && !isContactsChat(sessionKey))
    );
  } catch {
    return false;
  }
}

/** By chat, while its run lasts, what a refusal there tells the person; shared with the plugin graph's copy. */
export const ownerSetupNotes = resolveGlobalSingleton(
  Symbol.for("player-one.ownerSetupNotes"),
  () => new Map<string, string>(),
);

/**
 * Called as a run starts, so a refused call reads no store: whether refusals in this chat say how the owner names
 * himself. Only in a channel's direct chat that carries the owner's mark while the channel's owner list does not name
 * the peer, and never for a turn of an API caller or a webhook. Every other chat keeps the plain words. So does a
 * coding harness's chat with an agent, whose peer is a key and no person.
 */
export function noteOwnerSetup(sessionKey: string, origin: TurnOrigin["origin"]): void {
  ownerSetupNotes.delete(sessionKey);
  try {
    if (isHarnessChat({ sessionKey, startedBy: undefined })) {
      return;
    }
    const channel = externalDirectChatOf(sessionKey)?.channel;
    if (!channelCanAnswerAsOperator(channel) || origin === "api" || origin === "hook" || !isContactsChat(sessionKey)) {
      return;
    }
    const row = readSessionRow(sessionKey);
    if (row?.ownerAuthority === true && !sharedChatOfSessionRow(row)) {
      ownerSetupNotes.set(
        sessionKey,
        `This chat isn't set up as the owner's, so this isn't available here. Tell the person: if you are the owner, ${ownerSetupSteps(channel)}`,
      );
    }
  } catch {
    // A row that will not read leaves the plain words.
  }
}

/** What `noteOwnerSetup` left for this chat, or "" for the plain words. */
export function ownerSetupNote(sessionKey: string | undefined): string {
  return ownerSetupNotes.get(sessionKey ?? "") ?? "";
}

/** What the inside rule reads beyond the turn, given so a test can state it. Each may throw: a throw refuses. */
export type InsideRuleDeps = {
  isHosted: (sessionKey: string) => boolean;
  isLocalAgent: (agentId: string, sessionKey?: string) => boolean;
  /** A group or channel chat by its row (`readSessionSharedChat`): it has senders besides the operator. */
  isSharedChat: (sessionKey: string) => boolean;
  /** A contact's own chat (`isContactsChat`). */
  isContactsChat: (sessionKey: string) => boolean;
  /** The session a coding harness's session reports to (`readSessionLeadKey`); the store's when not given. */
  leadOf?: (sessionKey: string) => string | undefined;
};

export const defaultInsideRuleDeps: InsideRuleDeps = {
  isHosted: (sessionKey) => chatIsHosted({ sessionKey }),
  isLocalAgent: (agentId, sessionKey) => resolveAgentLocalResourcePrincipal(agentId, { sessionKey }) === "local",
  isSharedChat: readSessionSharedChat,
  isContactsChat,
};

/** How many coding harnesses above one another a chain may climb before it is refused. */
const MAX_HARNESS_HOPS = 8;

/**
 * The chats a session's standing is judged by: itself, the chat a helper descends from (its root), and for a coding
 * harness, whose key names no root, the sessions it reports to up to the first that is not a harness, with that one's
 * root. So a harness started from a group or a contact's chat, or from a helper of one, is judged by it. A chain longer
 * than `MAX_HARNESS_HOPS` harnesses throws, which refuses.
 */
function chatsOf(key: string, leadOf: (sessionKey: string) => string | undefined): string[] {
  const chats = [key];
  let cursor = key;
  for (let hop = 0; isAcpSessionKey(cursor); hop += 1) {
    if (hop >= MAX_HARNESS_HOPS) {
      throw new Error("harness chain too long");
    }
    const lead = leadOf(cursor)?.trim();
    if (!lead || chats.includes(lead)) {
      return chats;
    }
    chats.push(lead);
    cursor = lead;
  }
  const root = isSubagentSessionKey(cursor) ? resolveRootSessionKey(cursor) : undefined;
  return root && !chats.includes(root) ? [...chats, root] : chats;
}

/**
 * Whether a session's turns may pass an inside origin on to other work: a chat of this instance (not hosted for
 * another, nor descended from one), of an agent that is local (not sandboxed, not public), not a group or channel chat,
 * where other people write, and not a contact's own channel chat, nor descended from either. A store that throws says
 * no. A coding harness's own session passes it on: its report wakes its manager inside.
 */
export function insideSessionPassesOn(sessionKey: string, deps: InsideRuleDeps = defaultInsideRuleDeps): boolean {
  const key = sessionKey.trim();
  if (!key) {
    return false;
  }
  try {
    return chatsOf(key, deps.leadOf ?? readSessionLeadKey).every(
      (chat) =>
        !isA2aSessionKeyShape(chat) &&
        !deps.isHosted(chat) &&
        deps.isLocalAgent(resolveAgentIdFromSessionKey(chat), chat) &&
        !isSharedChatKey(chat) &&
        !deps.isSharedChat(chat) &&
        !deps.isContactsChat(chat) &&
        !isVoiceCallExtensionSessionKey(chat) &&
        !isSoftwareSessionKey(chat),
    );
  } catch {
    return false;
  }
}

/**
 * Whether the owner's own turn in a session may start a program on this computer (`agents/cli-owner-turn.ts`): not in a
 * chat hosted for somebody else, nor a contact's own chat, nor descended from either; and in a group or channel chat
 * only when the turn holds the owner's words alone (`ownersWordsOnly`).
 * The agent's own standing is that check's to read. Read only by that check, never by the inside rule. A store that
 * throws says no.
 */
export function ownerTurnMayRunProgramIn(
  sessionKey: string,
  turn: { ownersWordsOnly: boolean },
  deps: InsideRuleDeps = defaultInsideRuleDeps,
): boolean {
  const key = sessionKey.trim();
  if (!key) {
    return false;
  }
  try {
    return chatsOf(key, deps.leadOf ?? readSessionLeadKey).every(
      (chat) =>
        !deps.isHosted(chat) &&
        (turn.ownersWordsOnly || (!isSharedChatKey(chat) && !deps.isSharedChat(chat))) &&
        !deps.isContactsChat(chat),
    );
  } catch {
    return false;
  }
}

/**
 * Whether a session may use what the inside rule guards, apart from its turn: one whose turns pass an inside origin on
 * (`insideSessionPassesOn`), and not a coding harness's own session, which gets nothing from it: a harness does not
 * start harnesses or reach the paired computer through Arc.
 */
export function insideSessionMayDrive(sessionKey: string, deps: InsideRuleDeps = defaultInsideRuleDeps): boolean {
  return !isAcpSessionKey(sessionKey.trim()) && insideSessionPassesOn(sessionKey, deps);
}

/**
 * The turn a run holds, marked `sessionRefused` when its origin is the operator's or a scheduled job's (`cron`) and
 * its session may not pass an inside origin on (`insideSessionPassesOn`): a group or contact's chat, a sandboxed or
 * public agent's session, or a hosted chat. The turn itself is unchanged for the inside rule, which already refuses
 * its session, and for the operator-first queue; account-use checks read the mark as outside (`turn-use-context.ts`),
 * and what it sends, starts or schedules carries no inside or scheduled origin (`turnProvenanceStamp`,
 * `originToRecord`), so the words of the others in that chat never reach a harness, the PC, or an inside-only
 * account one hop on.
 */
export function withSessionPassOnMark<T extends TurnOrigin>(turn: T, sessionKey: string | undefined): T {
  if (
    (turn.origin !== "operator" && turn.origin !== "cron" && turn.ownerPhoneTurn !== true) ||
    !sessionKey?.trim() ||
    insideSessionPassesOn(sessionKey)
  ) {
    return turn;
  }
  return { ...turn, sessionRefused: true };
}
