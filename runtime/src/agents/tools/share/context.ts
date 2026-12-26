/**
 * What the `share` tool resolves before it acts (private-repo/1p/plans/shared-documents/
 * D28, L10, L12; findings 5 and 13): the chat's shares, a member by id or
 * name, documents by the tabs that show them, who prompted the turn, and the
 * causal chain a send carries. Every name the model gave is resolved against
 * this side's own rows here; nothing it typed is passed on unresolved.
 *
 * No module in this folder imports a widening export of the sharing service
 * (`SHARE_WIDENING_EXPORTS`, A44): widening goes through a card.
 */

import { randomUUID } from "node:crypto";
import { advanceA2aHopChain } from "../../../a2a/conversation/hop-guard.js";
import type { ShareDocumentPick } from "../../../canon/permission-requests-share.js";
import { getAgentRunContext } from "../../../infra/agent-events.js";
import { readPanels } from "../../../panels/store.js";
import type { PermissionRequestPromptedBy } from "../../../permission-requests/registry.js";
import { isContactOrigin } from "../../../sessions/message-origin.js";
import { shareableTabFile } from "../../../sharing/documents.js";
import { readShareChatChain } from "../../../sharing/files/budget-store.js";
import { shareMemberAuthorName } from "../../../sharing/labels.js";
import { parseSharePeerId } from "../../../sharing/paths.js";
import { listShareRoster } from "../../../sharing/store-roster.js";
import type { ShareRecord, ShareRosterMember } from "../../../sharing/store-rows.js";
import { listSharesForSession } from "../../../sharing/store.js";
import { SHARE_INPUT_CHANNEL } from "../../../sharing/types.js";
import { readRunOperatorTypedText } from "../../run-operator-text.js";
import { readRunTurnOrigin } from "../../turn-origin.js";
import type { OperatorDeviceTurn } from "../policy/operator-devices.js";

export type ShareToolContext = {
  agentId?: string;
  sessionKey?: string;
  runId?: string;
  messageChannel?: string;
  operatorDeviceTurn?: OperatorDeviceTurn;
};

/** The shares this chat holds, owned or joined, live or not. */
export function sharesOfChat(sessionKey: string): ShareRecord[] {
  return listSharesForSession(sessionKey).filter((share) => share.localSessionKey === sessionKey);
}

/** One of this chat's shares by its id, or by its name when the name is unambiguous. */
export function findChatShare(sessionKey: string, ref: unknown): ShareRecord | null {
  if (typeof ref !== "string" || !ref.trim()) {
    const shares = sharesOfChat(sessionKey).filter((share) => share.state === "active");
    return shares.length === 1 ? (shares[0] ?? null) : null;
  }
  const wanted = ref.trim();
  const shares = sharesOfChat(sessionKey);
  const byId = shares.find((share) => share.shareId === wanted);
  if (byId) {
    return byId;
  }
  const byName = shares.filter((share) => share.name === wanted);
  return byName.length === 1 ? (byName[0] ?? null) : null;
}

/** A member of a share other than this instance, by participant id, key id or name. */
export function findMember(share: ShareRecord, ref: unknown): ShareRosterMember | null {
  if (typeof ref !== "string" || !ref.trim()) {
    return null;
  }
  const wanted = ref.trim();
  const others = listShareRoster(share.localId).filter((member) => !member.isSelf);
  const exact = others.find((member) => member.participantId === wanted || member.keyId === wanted);
  if (exact) {
    return exact;
  }
  const lower = wanted.toLowerCase();
  const named = others.filter(
    (member) =>
      member.profile.displayName.toLowerCase() === lower ||
      member.agent.name.toLowerCase() === lower ||
      shareMemberAuthorName(member).toLowerCase() === lower,
  );
  return named.length === 1 ? (named[0] ?? null) : null;
}

/**
 * Documents as the card names them (finding 13): each by the tab that shows
 * it, given as the tab's id or the file's workspace path. Only a file tab open
 * in this chat, or the file open in one of its Files tabs, can be shared
 * (`shareableTabFile`); anything else answers which one.
 */
export function picksFromTabs(
  sessionKey: string,
  refs: unknown,
  now: number,
): { ok: true; picks: ShareDocumentPick[] } | { ok: false; unknown: string } {
  if (!Array.isArray(refs) || refs.length === 0) {
    return { ok: false, unknown: "(none)" };
  }
  const tabs = readPanels(sessionKey, now).state.tabs.flatMap((tab) => {
    const file = shareableTabFile(tab);
    return file ? [{ tabId: tab.id, ...file }] : [];
  });
  const picks: ShareDocumentPick[] = [];
  for (const ref of refs) {
    const wanted = typeof ref === "string" ? ref.trim() : "";
    const tab = tabs.find((candidate) => candidate.tabId === wanted || candidate.path === wanted);
    if (!tab) {
      return { ok: false, unknown: wanted || String(ref) };
    }
    picks.push(tab);
  }
  return { ok: true, picks };
}

/**
 * The share member whose words started this run, from the run's own input
 * provenance (finding 5): a `remote_peer` on the share channel. Null for a
 * turn the operator, a teammate or the runtime started.
 */
export function promptedByOfRun(runId: string | undefined): PermissionRequestPromptedBy | null {
  if (!runId) {
    return null;
  }
  const provenance = getAgentRunContext(runId)?.inputProvenance;
  if (provenance?.kind !== "remote_peer" || provenance.sourceChannel !== SHARE_INPUT_CHANNEL) {
    return null;
  }
  const peer = parseSharePeerId(provenance.remoteAuthor?.peerId);
  return peer
    ? {
        shareId: peer.shareId,
        participantId: peer.participantId,
        name: provenance.remoteAuthor?.displayName ?? "a member",
      }
    : null;
}

/**
 * Whether the operator gave this link: the message they typed on the dashboard started the run, and the link stands in
 * it. A link that came any other way does not count, in whichever chat: from a message that waited in the queue or
 * joined the turn, another channel, a teammate, a scheduled job or a file.
 */
export function operatorGaveLink(runId: string | undefined, link: string): boolean {
  const text = readRunOperatorTypedText(runId);
  if (!text || !link) {
    return false;
  }
  for (let at = text.indexOf(link); at !== -1; at = text.indexOf(link, at + 1)) {
    // The whole link, not a piece of a longer one.
    if (!/[\w/]/.test(text[at - 1] ?? "") && !/[\w/-]/.test(text[at + link.length] ?? "")) {
      return true;
    }
  }
  return false;
}

/**
 * The causal chain a send from this turn carries (L10): a turn a member's
 * words started advances the chain that reached this chat, and refuses past
 * the hop ceiling; any other turn starts a new one.
 */
export function chainForSend(
  ctx: ShareToolContext,
  sessionKey: string,
): { ok: true; chain: { id: string; hop: number } } | { ok: false; hop: number } {
  // Somebody outside this instance's own doors started the turn: a contact,
  // another instance, or a turn with no origin to name (`sessions/message-origin.ts`).
  const origin = (ctx.operatorDeviceTurn?.origin ?? readRunTurnOrigin(ctx.operatorDeviceTurn?.runId ?? ctx.runId))
    .origin;
  const fromOutside = origin === undefined || isContactOrigin(origin) || origin === "remote";
  const prompted = promptedByOfRun(ctx.runId) !== null || fromOutside;
  if (!prompted) {
    return { ok: true, chain: { id: randomUUID(), hop: 0 } };
  }
  const advanced = advanceA2aHopChain(readShareChatChain(sessionKey) ?? undefined, () => randomUUID());
  return advanced.ok
    ? { ok: true, chain: { id: advanced.chain.id, hop: advanced.chain.hop } }
    : { ok: false, hop: advanced.hop };
}
