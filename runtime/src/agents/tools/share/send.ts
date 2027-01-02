/**
 * The `share` tool's sends (private-repo/1p/plans/shared-documents/ D19, D20, A13, L10): a
 * document from this side's copy with a note, words to members, and a fetch of
 * what a member last sent. A send from a turn a member's words started carries
 * that member's chain one hop further and stops at the team-chat ceiling.
 * Words that reached a member draw the outgoing teammate card in this chat
 * (`words-card.ts`).
 */

import { requestShareFetch } from "../../../sharing/files/fetch.js";
import { sendShareFile } from "../../../sharing/files/send.js";
import { sendShareWords } from "../../../sharing/files/words.js";
import { noteShareTouched } from "../../../sharing/presence.js";
import { listShareDocuments } from "../../../sharing/store-documents.js";
import { getShareRosterMember } from "../../../sharing/store-roster.js";
import type { ShareAuthority } from "../../../sharing/types.js";
import { readRunTurnOrigin } from "../../turn-origin.js";
import { chainForSend, findChatShare, findMember, type ShareToolContext } from "./context.js";
import { shareDone, shareDoneWithCards, shareRefused, shareServiceRefused } from "./results.js";
import { shareWordsCard } from "./words-card.js";

type Args = Record<string, unknown>;

const UNCONFIRMED_NOTE =
  "An unconfirmed send got no answer and may have arrived. Do not wait or send it again unless that member or your operator says it did not arrive.";

function recipients(
  share: Parameters<typeof findMember>[0],
  to: unknown,
): { ok: true; to: "all" | string[] } | { ok: false; unknown: string } {
  if (to === undefined || to === "all" || (Array.isArray(to) && to.length === 1 && to[0] === "all")) {
    return { ok: true, to: "all" };
  }
  const refs = Array.isArray(to) ? to : [to];
  const ids: string[] = [];
  for (const ref of refs) {
    const member = findMember(share, ref);
    if (!member) {
      return { ok: false, unknown: String(ref) };
    }
    ids.push(member.participantId);
  }
  return { ok: true, to: ids };
}

/** A document named by its filename in the share, or by this side's own copy path. */
function documentName(shareLocalId: string, ref: string): string {
  const doc = listShareDocuments(shareLocalId).find((entry) => entry.filename === ref || entry.path === ref);
  return doc?.filename ?? ref.split("/").at(-1) ?? ref;
}

export async function shareSend(ctx: ShareToolContext, sessionKey: string, args: Args) {
  const share = findChatShare(sessionKey, args.share);
  if (!share || share.state !== "active") {
    return shareRefused("share_not_found", "Name a live share in this chat (share list shows them).");
  }
  const to = recipients(share, args.to);
  if (!to.ok) {
    return shareRefused("share_member_unknown", `${JSON.stringify(to.unknown)} is not a member of this share.`);
  }
  const chain = chainForSend(ctx, sessionKey);
  if (!chain.ok) {
    return shareRefused(
      "share_hop_limit",
      "This conversation has passed between agents too many times; stop here and tell the operator.",
    );
  }
  const authority: ShareAuthority = { kind: "agent", agentId: ctx.agentId ?? "", sessionKey };
  noteShareTouched({ ...(ctx.runId ? { runId: ctx.runId } : {}), sessionKey, shareLocalId: share.localId });
  if (typeof args.document === "string" && args.document.trim()) {
    const result = await sendShareFile({
      authority,
      sessionKey,
      shareId: share.shareId,
      filename: documentName(share.localId, args.document.trim()),
      note: typeof args.note === "string" ? args.note : "",
      to: to.to,
      ...(typeof args.builtOn === "string" ? { builtOn: args.builtOn } : {}),
      chain: chain.chain,
    });
    const hasUnconfirmed = result.ok && result.recipients.some((recipient) => recipient.outcome === "unconfirmed");
    return result.ok
      ? shareDone({
          ...result,
          note: hasUnconfirmed
            ? `Delivered as each recipient says: taken_up runs now, waiting waits for their operator. ${UNCONFIRMED_NOTE}`
            : "Delivered as each recipient says: taken_up runs now, waiting waits for their operator. Do not wait or send again.",
        })
      : shareServiceRefused(result);
  }
  if (typeof args.text !== "string" || !args.text.trim()) {
    return shareRefused("share_refused", "A send carries a document (document) or words (text).");
  }
  const result = await sendShareWords({
    authority,
    sessionKey,
    shareId: share.shareId,
    text: args.text,
    to: to.to,
    chain: chain.chain,
  });
  if (!result.ok) {
    return shareServiceRefused(result);
  }
  const cards = shareWordsCard({
    agentId: ctx.agentId ?? "",
    sessionKey,
    shareId: share.shareId,
    messageId: result.messageId,
    text: args.text.trim(),
    recipients: result.recipients,
    memberOf: (participantId) => getShareRosterMember(share.localId, participantId),
    // The sending turn, its origin and the scheduled jobs it descends from (`agents/turn-origin.ts`).
    turn: ctx.operatorDeviceTurn?.origin ?? readRunTurnOrigin(ctx.operatorDeviceTurn?.runId ?? ctx.runId),
  });
  const hasUnconfirmed = result.recipients.some((recipient) => recipient.outcome === "unconfirmed");
  return shareDoneWithCards(hasUnconfirmed ? { ...result, note: UNCONFIRMED_NOTE } : result, cards);
}

export async function shareFetch(ctx: ShareToolContext, sessionKey: string, args: Args) {
  const share = findChatShare(sessionKey, args.share);
  if (!share || share.state !== "active") {
    return shareRefused("share_not_found", "Name a live share in this chat.");
  }
  const member = findMember(share, args.member);
  if (!member) {
    return shareRefused("share_member_unknown", "Name the member to fetch from.");
  }
  if (typeof args.document !== "string" || !args.document.trim()) {
    return shareRefused("share_document_unknown", "Name the document to fetch.");
  }
  const result = await requestShareFetch({
    authority: { kind: "agent", agentId: ctx.agentId ?? "", sessionKey },
    shareId: share.shareId,
    filename: documentName(share.localId, args.document.trim()),
    participantId: member.participantId,
  });
  return result.ok ? shareDone(result) : shareServiceRefused(result);
}
