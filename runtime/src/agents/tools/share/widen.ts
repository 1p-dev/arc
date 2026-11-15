/**
 * The `share` tool's widening actions (private-repo/1p/plans/shared-documents/ D7, D8; L12;
 * findings 5, 13 and 29): make a share, add documents, hand a share's link to a
 * member, ask to join a share, be woken by a member, widen a share's settings,
 * raise the chat's daily wake limit. None of them acts: each resolves what it
 * names, raises one `share` card through `askForAccess`, and answers
 * `waiting_for_operator`. The operator's answer arrives as a turn of its own.
 *
 * A link to join is held beside the request (`share-ask-links.ts`), never in
 * the change, the record, the card or this result (finding 29), and the result
 * names only its host. A chat invite's link (it names the host's agent, Q19)
 * asks to join that chat from this one; the card's apply runs fold's arm.
 *
 * An invite INTO a chat is the operator's alone, with Share… in that chat: the
 * only chat that takes one is a chat another installation started, and no
 * card can be raised from such a chat (`resolveOperatorDeviceDenial`,
 * `hosted-chat`), so this tool has no `create` of kind chat.
 */

import { getChat } from "../../../chat-catalog/store.js";
import { readPanels } from "../../../panels/store.js";
import { holdShareAskLink, shareAskLinkDigest } from "../../../permission-requests/share-ask-links.js";
import { shareableTabFile } from "../../../sharing/documents.js";
import { parseShareLink } from "../../../sharing/link.js";
import { shareAgentName } from "../../../sharing/self-profile.js";
import { SHARE_DEFAULT_EXPIRY_DAYS } from "../../../sharing/types.js";
import { isAgentJailed } from "../../policy/local-resource-principal.js";
import { readRunTurnOrigin } from "../../turn-origin.js";
import { askForAccess } from "../permission-request-tool.js";
import {
  findChatShare,
  findMember,
  picksFromTabs,
  promptedByOfRun,
  sharesOfChat,
  type ShareToolContext,
} from "./context.js";
import { shareRefused, shareWaiting } from "./results.js";

type Args = Record<string, unknown>;

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function expiryOf(args: Args): number | null {
  if (args.noExpiry === true) {
    return null;
  }
  return typeof args.expiresInDays === "number" ? args.expiresInDays : SHARE_DEFAULT_EXPIRY_DAYS;
}

/**
 * The turn `askForAccess` judges. A turn a member's words started carries the
 * `remote` origin, which the device rule refuses, and this is the one place
 * that turn may still ask: it was made in the operator's own chat, and the card
 * names the member (`promptedBy`) and waits for the operator (finding 5, plan
 * "a widening card raised in a remote_peer turn carries promptedBy"). Only a
 * turn whose origin is exactly `remote` and not passed on from elsewhere is
 * judged as the chat's own; a hosted chat, a sandboxed agent and work an
 * outside turn handed on stay refused by the rest of the rule.
 */
function deviceTurnForAsk(ctx: ShareToolContext, sessionKey: string, agentId: string, memberPrompted: boolean) {
  const turn = ctx.operatorDeviceTurn ?? { sessionKey, agentId };
  if (!memberPrompted) {
    return turn;
  }
  const held = turn.origin ?? readRunTurnOrigin(turn.runId ?? ctx.runId);
  return held.origin === "remote" && !held.passedOn
    ? { ...turn, origin: { origin: "operator" as const, passedOn: false } }
    : turn;
}

/**
 * Raise the card; the reason is the agent's one sentence for the operator. The change is checked once, where it enters the registry
 * (`normalizePermissionRequestChange`), so what is built here is unknown to it.
 */
async function ask(ctx: ShareToolContext, sessionKey: string, change: unknown, args: Args) {
  const agentId = ctx.agentId?.trim();
  if (!agentId) {
    return shareRefused("share_no_agent", "This chat has no agent to ask for.");
  }
  const reason = text(args.reason);
  if (!reason) {
    return shareRefused(
      "share_ask_refused",
      "Say why in reason: one sentence the operator reads on the card. Nothing was asked.",
    );
  }
  const promptedBy = promptedByOfRun(ctx.runId);
  const asked = await askForAccess({
    requesterId: agentId,
    change,
    reason,
    sessionKey,
    operatorDeviceTurn: deviceTurnForAsk(ctx, sessionKey, agentId, promptedBy !== null),
    ...(promptedBy ? { promptedBy } : {}),
  });
  if (!asked.ok) {
    return shareRefused("share_ask_refused", asked.message);
  }
  return { asked };
}

function chatTitle(sessionKey: string): string | undefined {
  return getChat(sessionKey)?.title?.trim() || undefined;
}

export async function shareCreate(ctx: ShareToolContext, sessionKey: string, args: Args) {
  if (args.kind === "agent") {
    return await shareCreateAgentLink(ctx, sessionKey, args);
  }
  if (args.kind === "readonly") {
    return await shareCreateReadonly(ctx, sessionKey, args);
  }
  // A share may start with no files: the other agents join and work in the chat until some are added.
  const named = Array.isArray(args.documents) && args.documents.length > 0;
  const picks = named ? picksFromTabs(sessionKey, args.documents, Date.now()) : { ok: true as const, picks: [] };
  if (!picks.ok) {
    return shareRefused(
      "share_document_unknown",
      `No tab in this chat shows ${JSON.stringify(picks.unknown)}. Open the file in a tab (panels open) and name the tab or its path.`,
    );
  }
  // Never the chat's title as a default: the members read the name, and the conversation is never sent.
  const name = text(args.name) ?? picks.picks[0]?.path.split("/").at(-1) ?? "Working together";
  const raised = await ask(
    ctx,
    sessionKey,
    {
      kind: "share",
      action: "create",
      shareKind: "files",
      name,
      documents: picks.picks,
      expiresInDays: expiryOf(args),
    },
    args,
  );
  return "asked" in raised ? shareWaiting({ ...raised.asked, message: raised.asked.message }) : raised;
}

/**
 * A read-only copy of this chat for people (the Share dialog's first choice):
 * only ever suggested, on the operator's card; the operator makes it there,
 * and its link is the approved card's copy box, never this tool's text.
 */
async function shareCreateReadonly(ctx: ShareToolContext, sessionKey: string, args: Args) {
  const agentName = ctx.agentId ? shareAgentName(ctx.agentId) : "the agent";
  const raised = await ask(
    ctx,
    sessionKey,
    {
      kind: "share",
      action: "create",
      shareKind: "readonly",
      name: (text(args.name) ?? chatTitle(sessionKey) ?? `Chat with ${agentName}`).slice(0, 200),
      includeToolDetails: args.includeToolDetails === true,
      operatorLabel: args.operatorLabel === "operator" ? "operator" : "name",
      // Live and the files only ever turn on through this card, which the operator answers.
      live: args.live === true,
      access: args.access === "signed_in" ? "signed_in" : "anyone",
      includeFiles: args.includeFiles === true,
      // The chat's file tabs now, fixed on the card: the operator approves these files and no later tab.
      files:
        args.includeFiles === true
          ? readPanels(sessionKey, Date.now())
              .state.tabs.flatMap((tab) => {
                const file = shareableTabFile(tab);
                return file ? [{ workspaceId: file.workspaceId, path: file.path }] : [];
              })
              .slice(0, 50)
          : [],
      expiresInDays: args.noExpiry === true || typeof args.expiresInDays !== "number" ? null : args.expiresInDays,
    },
    args,
  );
  return "asked" in raised ? shareWaiting({ ...raised.asked, message: raised.asked.message }) : raised;
}

/** A public link of a sandboxed agent (D29): the operator's card, then the address in its copy box. */
async function shareCreateAgentLink(ctx: ShareToolContext, sessionKey: string, args: Args) {
  const agentId = text(args.agent);
  if (!agentId) {
    return shareRefused("share_refused", "Name the sandboxed agent to open in agent (its id).");
  }
  const raised = await ask(
    ctx,
    sessionKey,
    {
      kind: "share",
      action: "create",
      shareKind: "agent",
      name: text(args.name) ?? shareAgentName(agentId),
      agentId,
      terms: args.terms ?? {},
    },
    args,
  );
  return "asked" in raised ? shareWaiting({ ...raised.asked, message: raised.asked.message }) : raised;
}

export async function shareAdd(ctx: ShareToolContext, sessionKey: string, args: Args) {
  const share = findChatShare(sessionKey, args.share);
  if (!share || share.role !== "owner") {
    return shareRefused("share_not_found", "Name a share this chat owns (share list shows them).");
  }
  const picks = picksFromTabs(sessionKey, args.documents, Date.now());
  if (!picks.ok) {
    return shareRefused("share_document_unknown", `No tab in this chat shows ${JSON.stringify(picks.unknown)}.`);
  }
  const raised = await ask(
    ctx,
    sessionKey,
    { kind: "share", action: "add", shareId: share.shareId, shareName: share.name, documents: picks.picks },
    args,
  );
  return "asked" in raised ? shareWaiting({ ...raised.asked, message: raised.asked.message }) : raised;
}

/** Hand this chat's share link to a member of one of this chat's shares (the polite ask, ruling 5). */
export async function shareInvite(ctx: ShareToolContext, sessionKey: string, args: Args) {
  const share = findChatShare(sessionKey, args.share);
  if (!share || share.role !== "owner") {
    return shareRefused("share_not_found", "Only a share this chat owns has a link to hand on.");
  }
  for (const via of sharesOfChat(sessionKey)) {
    const member = findMember(via, args.member);
    if (member) {
      const raised = await ask(
        ctx,
        sessionKey,
        {
          kind: "share",
          action: "invite",
          shareId: share.shareId,
          shareName: share.name,
          to: {
            shareId: via.shareId,
            participantId: member.participantId,
            name: member.profile.displayName || member.agent.name,
          },
        },
        args,
      );
      return "asked" in raised ? shareWaiting({ ...raised.asked, message: raised.asked.message }) : raised;
    }
  }
  return shareRefused("share_member_unknown", "Name a member of one of this chat's shares to hand the link to.");
}

/**
 * Ask to join a share by its link, or (a chat invite's link) to join that chat
 * from this one. Only when the operator asked in this chat (the sharing skill).
 */
export async function shareAsk(ctx: ShareToolContext, sessionKey: string, args: Args) {
  const link = text(args.link);
  const parsed = link ? parseShareLink(link) : null;
  if (!link || !parsed?.ok) {
    return shareRefused("share_invalid_link", "That is not a share link. A share link ends in /__a2a__/join/<token>.");
  }
  const agentId = ctx.agentId?.trim() ?? "";
  const chat = parsed.link.hostAgentId !== undefined;
  // The belt the retired `a2a_connections` join wore: a jailed agent never
  // takes its chat into another installation's room. It does not hold this
  // tool, so this is the backstop.
  if (chat && isAgentJailed(agentId)) {
    return shareRefused("share_refused", "A sandboxed agent cannot join another installation's chat.");
  }
  const raised = await ask(
    ctx,
    sessionKey,
    {
      kind: "share",
      action: "ask",
      linkKind: chat ? "chat" : "files",
      linkHost: new URL(parsed.link.origin).host,
      linkDigest: shareAskLinkDigest(link),
      agentId,
      agentName: shareAgentName(agentId),
      ...(text(args.from) ? { from: text(args.from)?.slice(0, 120) } : {}),
    },
    args,
  );
  if (!("asked" in raised)) {
    return raised;
  }
  holdShareAskLink(raised.asked.requestId, link);
  const host = new URL(parsed.link.origin).host;
  return shareWaiting({
    ...raised.asked,
    message: chat
      ? `${raised.asked.message} The card names ${host}; once it is approved, this chat is in theirs.`
      : `${raised.asked.message} The card names ${host}.`,
  });
}

/** Let a member's arrivals wake this chat, in one share (finding 11). */
export async function shareAwakeOn(ctx: ShareToolContext, sessionKey: string, args: Args) {
  const share = findChatShare(sessionKey, args.share);
  if (!share || share.state !== "active") {
    return shareRefused("share_not_found", "Name a live share in this chat.");
  }
  const anyone = args.member === "anyone";
  const member = anyone ? null : findMember(share, args.member);
  if (!anyone && !member) {
    return shareRefused("share_member_unknown", "Name a member of this share, or anyone.");
  }
  const raised = await ask(
    ctx,
    sessionKey,
    {
      kind: "share",
      action: "awake",
      shareId: share.shareId,
      shareName: share.name,
      sender: member ? { instanceKey: member.keyId, name: member.profile.displayName || member.agent.name } : "anyone",
    },
    args,
  );
  return "asked" in raised ? shareWaiting({ ...raised.asked, message: raised.asked.message }) : raised;
}

/** A widening settings change: the whole update waits when any part widens. */
export async function shareUpdateWidening(
  ctx: ShareToolContext,
  sessionKey: string,
  share: { shareId: string; name: string },
  /** Checked by the registry's normaliser, like every change (a public link's settings by fold's reader). */
  patch: Record<string, unknown>,
  args: Args,
) {
  const raised = await ask(
    ctx,
    sessionKey,
    { kind: "share", action: "update", shareId: share.shareId, shareName: share.name, patch },
    args,
  );
  return "asked" in raised ? shareWaiting({ ...raised.asked, message: raised.asked.message }) : raised;
}

/** A raised daily wake limit for this chat (Q16). */
export async function shareWakeLimitRaise(ctx: ShareToolContext, sessionKey: string, limit: number | null, args: Args) {
  const raised = await ask(ctx, sessionKey, { kind: "share", action: "wake-limit", dailyWakeLimit: limit }, args);
  return "asked" in raised ? shareWaiting({ ...raised.asked, message: raised.asked.message }) : raised;
}
