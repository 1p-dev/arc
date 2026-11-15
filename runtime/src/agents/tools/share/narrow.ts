/**
 * The `share` tool's narrowing actions (private-repo/1p/plans/shared-documents/ D8 and the
 * operator's ruling on group 5): stop being woken, turn a document Off, bring
 * an expiry forward, lower the chat's daily wake limit, rotate the link, remove
 * a member, leave, end. The chat's own agent may do each at once, with the
 * agent's authority, and each writes its `share-notice` in the chat. An
 * `update` with any widening part waits for a card instead (the classifier is
 * core's one, `classifyOwnedShareUpdate`).
 *
 * `rotate` and `end` also take, by id, a share with no files: an invite into
 * this chat (the chat kind) or a public link (the agent kind, D29), which has
 * no chat at all. The service's narrowing check decides who may (core's
 * `requireNarrowing`): the invite's chat's own agent, and for a public link
 * the main agent or the agent it publishes; any other agent is refused there,
 * never here. A read-only copy of this chat is narrowed the same way, by its
 * id (`list` shows it), and only this chat's own.
 */

import type { ShareRequestChange } from "../../../canon/permission-requests-share.js";
import { SHARE_DAILY_WAKE_LIMIT_RULE, isShareDailyWakeLimit } from "../../../sharing/budget.js";
import { readShareChatBudget } from "../../../sharing/files/budget-store.js";
import { classifyOwnedShareUpdate } from "../../../sharing/owner-update.js";
import { noteShareTouched } from "../../../sharing/presence.js";
import { endReadonlyShare, rotateReadonlyShare } from "../../../sharing/readonly/arm.js";
import { getReadonlyCopy } from "../../../sharing/readonly/store.js";
import {
  endShare,
  leaveShare,
  lookupShare,
  removeShareMember,
  rotateShareLink,
  setChatAlways,
  setChatBudgetLimit,
  updateShareSettings,
} from "../../../sharing/service.js";
import type { ShareRecord } from "../../../sharing/store-rows.js";
import type { ShareAuthority } from "../../../sharing/types.js";
import { findChatShare, findMember, type ShareToolContext } from "./context.js";
import { shareDone, shareRefused, shareServiceRefused } from "./results.js";
import { shareUpdateWidening, shareWakeLimitRaise } from "./widen.js";

type Args = Record<string, unknown>;

function agentAuthority(ctx: ShareToolContext, sessionKey: string): ShareAuthority {
  return { kind: "agent", agentId: ctx.agentId ?? "", sessionKey };
}

function touched(ctx: ShareToolContext, sessionKey: string, shareLocalId: string): void {
  noteShareTouched({ ...(ctx.runId ? { runId: ctx.runId } : {}), sessionKey, shareLocalId });
}

export async function shareAwakeOff(ctx: ShareToolContext, sessionKey: string, args: Args) {
  const share = findChatShare(sessionKey, args.share);
  if (!share) {
    return shareRefused("share_not_found", "Name a share in this chat.");
  }
  const anyone = args.member === "anyone";
  const member = anyone ? null : findMember(share, args.member);
  if (!anyone && !member) {
    return shareRefused("share_member_unknown", "Name a member of this share, or anyone.");
  }
  const result = await setChatAlways({
    authority: agentAuthority(ctx, sessionKey),
    sessionKey,
    shareId: share.shareId,
    senderKey: member ? member.keyId : "*",
    on: false,
  });
  return result.ok ? shareDone({ always: false, share: share.shareId }) : shareServiceRefused(result);
}

/** `update`: a share's settings, or this chat's daily wake limit when no share is named and a limit is. */
export async function shareUpdate(ctx: ShareToolContext, sessionKey: string, args: Args) {
  if (args.dailyWakeLimit !== undefined && args.share === undefined) {
    // Read once, before the budget or a card is touched (code review AG-3): a
    // caller that reaches execute past the argument check (`/tools/invoke`)
    // once turned "abc" into NaN, which classed as narrowing and stored NULL,
    // no limit at all.
    const limit = args.dailyWakeLimit;
    if (!isShareDailyWakeLimit(limit)) {
      return shareRefused("share_refused", SHARE_DAILY_WAKE_LIMIT_RULE);
    }
    const current = readShareChatBudget(sessionKey).dayLimit;
    const raising = limit === null ? current !== null : current !== null && limit > current;
    if (raising) {
      return await shareWakeLimitRaise(ctx, sessionKey, limit, args);
    }
    const result = await setChatBudgetLimit({
      authority: agentAuthority(ctx, sessionKey),
      sessionKey,
      dailyWakeLimit: limit,
    });
    return result.ok ? shareDone({ dailyWakeLimit: limit }) : shareServiceRefused(result);
  }
  if (args.terms !== undefined && typeof args.share === "string") {
    const agentShare = lookupShare(args.share.trim());
    if (agentShare.ok && agentShare.share.kind === "agent" && agentShare.share.role === "owner") {
      // A public link has no chat to bind it, so its settings change through the operator's card (D29).
      return await shareUpdateWidening(
        ctx,
        sessionKey,
        { shareId: agentShare.share.shareId, name: agentShare.share.name },
        { agent: args.terms },
        args,
      );
    }
  }
  const share = findChatShare(sessionKey, args.share);
  if (!share || share.role !== "owner") {
    return shareRefused("share_not_found", "Name a share this chat owns.");
  }
  const patch: Extract<ShareRequestChange, { action: "update" }>["patch"] = {};
  if (args.noExpiry === true) {
    patch.expiresInDays = null;
  } else if (typeof args.expiresInDays === "number") {
    patch.expiresInDays = args.expiresInDays;
  }
  if (typeof args.document === "string" && typeof args.on === "boolean") {
    patch.documents = [{ filename: args.document, state: args.on ? "on" : "off" }];
  }
  if (typeof args.name === "string" && args.name.trim()) {
    patch.name = args.name.trim();
  }
  if (Object.keys(patch).length === 0) {
    return shareRefused("share_refused", "Name what to change: expiresInDays or noExpiry, document with on, or name.");
  }
  const kind = classifyOwnedShareUpdate(share, patch, Date.now());
  if (kind === "widening") {
    return await shareUpdateWidening(ctx, sessionKey, { shareId: share.shareId, name: share.name }, patch, args);
  }
  const result = await updateShareSettings(agentAuthority(ctx, sessionKey), { shareId: share.shareId, patch });
  touched(ctx, sessionKey, share.localId);
  return result.ok ? shareDone({ updated: share.shareId }) : shareServiceRefused(result);
}

/** `drop`: a document Off in a share this chat owns. */
export async function shareDrop(ctx: ShareToolContext, sessionKey: string, args: Args) {
  if (typeof args.document !== "string") {
    return shareRefused("share_document_unknown", "Name the document to stop sharing.");
  }
  return await shareUpdate(ctx, sessionKey, { share: args.share, document: args.document, on: false });
}

/**
 * A share with no files that `rotate` and `end` may name by id: this chat's
 * own invite, or a public link this instance owns. Null for anything else,
 * another chat's invite included, so its existence is not told.
 */
function linkShareNamed(sessionKey: string, ref: unknown): ShareRecord | null {
  if (typeof ref !== "string" || !ref.trim()) {
    return null;
  }
  const found = lookupShare(ref.trim());
  if (!found.ok || found.share.role !== "owner") {
    return null;
  }
  const { share } = found;
  return share.kind === "agent" || (share.kind === "chat" && share.localSessionKey === sessionKey) ? share : null;
}

/** A files share of this chat, or a share with no files named by id. */
function ownedShareNamed(sessionKey: string, ref: unknown): ShareRecord | null {
  const share = findChatShare(sessionKey, ref) ?? linkShareNamed(sessionKey, ref);
  return share?.role === "owner" ? share : null;
}

/** A read-only copy of THIS chat by its id: the only copy the chat's agent may narrow. */
function chatCopyNamed(sessionKey: string, ref: unknown): string | null {
  const copy = typeof ref === "string" ? getReadonlyCopy(ref.trim()) : null;
  return copy && copy.sessionKey === sessionKey ? copy.localId : null;
}

export async function shareRotate(ctx: ShareToolContext, sessionKey: string, args: Args) {
  const copyId = chatCopyNamed(sessionKey, args.share);
  if (copyId) {
    const moved = await rotateReadonlyShare(agentAuthority(ctx, sessionKey), { shareId: copyId });
    return moved.ok
      ? shareDone({
          rotated: copyId,
          note: "The old link to the read-only copy no longer works. The operator reads the new one in the Share dialog.",
        })
      : shareServiceRefused(moved);
  }
  const share = ownedShareNamed(sessionKey, args.share);
  if (!share) {
    return shareRefused(
      "share_not_found",
      "Only a share this chat owns, or a public link by its id, has a link to rotate.",
    );
  }
  const result = await rotateShareLink(agentAuthority(ctx, sessionKey), { shareId: share.shareId });
  if (!result.ok) {
    return shareServiceRefused(result);
  }
  // The new link is the operator's to read in the share's dialog, never this result (Q12).
  return shareDone({
    rotated: share.shareId,
    ...(result.endedConversations !== undefined ? { endedConversations: result.endedConversations } : {}),
    note:
      share.kind === "agent"
        ? "The old address no longer works, and every conversation it carried has ended. The operator reads the new one on Sharing."
        : "The old link no longer works. The operator reads the new one in the share's dialog.",
  });
}

export async function shareRemove(ctx: ShareToolContext, sessionKey: string, args: Args) {
  const share = findChatShare(sessionKey, args.share);
  if (!share || share.role !== "owner") {
    return shareRefused("share_not_found", "Only the owner removes members.");
  }
  const member = findMember(share, args.member);
  if (!member) {
    return shareRefused("share_member_unknown", "Name a member of this share.");
  }
  const result = await removeShareMember(agentAuthority(ctx, sessionKey), {
    shareId: share.shareId,
    participantId: member.participantId,
  });
  return result.ok ? shareDone({ removed: member.participantId }) : shareServiceRefused(result);
}

export async function shareLeave(ctx: ShareToolContext, sessionKey: string, args: Args) {
  const share = findChatShare(sessionKey, args.share);
  if (!share || share.role !== "member") {
    return shareRefused("share_not_found", "Leave names a share this chat joined.");
  }
  const result = await leaveShare(agentAuthority(ctx, sessionKey), { shareId: share.shareId });
  return result.ok ? shareDone({ left: share.shareId }) : shareServiceRefused(result);
}

export async function shareEnd(ctx: ShareToolContext, sessionKey: string, args: Args) {
  const copyId = chatCopyNamed(sessionKey, args.share);
  if (copyId) {
    // Ending a read-only copy deletes it: its link stops and its snapshot is gone.
    const ended = await endReadonlyShare(agentAuthority(ctx, sessionKey), { shareId: copyId });
    return ended.ok ? shareDone({ ended: copyId }) : shareServiceRefused(ended);
  }
  const share = ownedShareNamed(sessionKey, args.share);
  if (!share) {
    return shareRefused(
      "share_not_found",
      "Only a share this chat owns, or a public link by its id, can be ended from here.",
    );
  }
  const result = await endShare(agentAuthority(ctx, sessionKey), { shareId: share.shareId });
  return result.ok ? shareDone({ ended: share.shareId }) : shareServiceRefused(result);
}
