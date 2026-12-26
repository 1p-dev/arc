/**
 * An approved `share` card, applied (private-repo/1p/plans/shared-documents/ D7, D8, L12;
 * findings 13 and 29): the `share` arm of `permission-requests/host.ts`.
 *
 * Every widening act runs under the decision's own authority
 * (`{ kind: "decision", requestId }`), through the same service functions the
 * operator's dialog calls, and in the chat that asked (the record's session
 * key, never a field of the change). What the card showed is what is done:
 * a document is shared only while its tab still shows the path the card named,
 * and an ask posts only the link held for it, checked against the digest the
 * card carried. A refusal throws with words for the operator, so the card
 * stays and nothing changes.
 *
 * Only an approved `create` hands its link back, and only as the approved
 * entry's data (`copy`), never in the agent's text (L12).
 *
 * A chat joined from an invite's link (the chat kind, Q19) runs fold's arm: it
 * is joined FROM the chat that asked, with its agent, the way a `teammate`
 * consult works, and the agent is told which imported agent to send to, from
 * the apply's `joined`.
 */

import { randomUUID } from "node:crypto";
import { resolveA2aExpectedOrigin } from "../../a2a/http/request-url.js";
import { joinChatShare } from "../../a2a/invites/share-arm.js";
import { reportTurnFor } from "../../agents/turn-origin.js";
import {
  SHARE_TOOL_NAME,
  type ShareDocumentPick,
  type ShareRequestChange,
} from "../../canon/permission-requests-share.js";
import { readPanels } from "../../panels/store.js";
import type {
  PermissionRequestApplied,
  PermissionRequestApproval,
  PermissionRequestRecord,
} from "../../permission-requests/registry.js";
import { shareAskLinkDigest, takeShareAskLink } from "../../permission-requests/share-ask-links.js";
import { turnProvenanceStamp } from "../../sessions/message-origin.js";
import { postShareVerb } from "../client.js";
import { fileTabSource } from "../documents.js";
import { deriveShareLink, parseShareLink } from "../link.js";
import { createReadonlyShare } from "../readonly/arm.js";
import { addShareDocuments, askToJoin, createShare, lookupShare, updateShareSettings } from "../service.js";
import { findShareRosterMemberByKey, getShareRosterMember } from "../store-roster.js";
import type { ShareRecord } from "../store-rows.js";
import { SHARE_WIRE_VERSION, type ShareAuthority, type ShareRefusal } from "../types.js";
import { setShareChatAlways, setShareChatBudgetLimit } from "../wake.js";
import { newShareChain } from "./send-dispatch.js";

function sessionOf(record: PermissionRequestRecord): string {
  if (!record.sessionKey) {
    throw new Error("This request has no chat to act in, so nothing was changed.");
  }
  return record.sessionKey;
}

/** Each pick's tab still shows the path the card named (finding 13); else nothing is shared. */
function tabsStillShowing(sessionKey: string, picks: readonly ShareDocumentPick[]): Array<{ tabId: string }> {
  const panels = readPanels(sessionKey, Date.now()).state;
  for (const pick of picks) {
    const source = fileTabSource(panels, pick.tabId);
    if (!source.ok || source.workspaceId !== pick.workspaceId || source.path !== pick.path) {
      throw new Error(`The tab for ${pick.path} no longer shows that file, so nothing was shared. Ask again.`);
    }
  }
  return picks.map((pick) => ({ tabId: pick.tabId }));
}

/**
 * Ownership check shared by raise-time validation (`checkShareRequestChange`)
 * and apply-time enforcement (`ownedByAskingChat`) (security code review, note 20):
 * - `add` acts only on a `files` share the asking chat owns;
 * - `update` acts on a chat-bound share (`files` or `chat`) only when the asking
 *   chat owns it, and on a public link (`agent`, which has no chat) when owned.
 */
function ownershipProblemFor(share: ShareRecord, sessionKey: string, mode: "add" | "update"): string | null {
  if (mode === "add") {
    return share.kind === "files" && share.role === "owner" && share.localSessionKey === sessionKey
      ? null
      : "That share is not one this chat owns, so nothing was changed.";
  }
  if (share.kind === "agent") {
    return share.role === "owner" ? null : "That share is not one this chat owns, so nothing was changed.";
  }
  return share.role === "owner" && share.localSessionKey === sessionKey
    ? null
    : "That share is not one this chat owns, so nothing was changed.";
}

function shareNameProblemFor(claimed: string, actual: string): string | null {
  return claimed === actual.trim() ? null : "The share name on this request does not match that share.";
}

/**
 * Check a `share` permission request before any card is raised (security code
 * review, note 20; T-60f4bbd30976): a card naming another chat's share, a share
 * that does not exist, or a spoofed share name is refused here rather than only
 * at apply time, so no card ever shows a model-chosen name for a share this
 * chat does not hold.
 */
export function checkShareRequestChange(change: ShareRequestChange, sessionKey?: string): string | null {
  const chat = sessionKey?.trim();
  if (!chat) {
    return "This request has no chat to act in, so nothing was changed.";
  }
  switch (change.action) {
    case "create":
    case "ask":
    case "wake-limit":
      return null;
    case "add": {
      const found = lookupShare(change.shareId);
      if (!found.ok) {
        return found.message;
      }
      return ownershipProblemFor(found.share, chat, "add") ?? shareNameProblemFor(change.shareName, found.share.name);
    }
    case "update": {
      const found = lookupShare(change.shareId);
      if (!found.ok) {
        return found.message;
      }
      return (
        ownershipProblemFor(found.share, chat, "update") ?? shareNameProblemFor(change.shareName, found.share.name)
      );
    }
    case "invite": {
      const found = lookupShare(change.shareId);
      if (!found.ok) {
        return found.message;
      }
      if (found.share.role !== "owner" || found.share.localSessionKey !== chat) {
        return "Only the owner's chat can hand on this share's link.";
      }
      const nameProblem = shareNameProblemFor(change.shareName, found.share.name);
      if (nameProblem) {
        return nameProblem;
      }
      const via = lookupShare(change.to.shareId);
      if (!via.ok) {
        return via.message;
      }
      if (via.share.localSessionKey !== chat) {
        return "That member's share is not in this chat, so the link was not sent.";
      }
      const member = getShareRosterMember(via.share.localId, change.to.participantId);
      if (!member || member.isSelf) {
        return "That member is no longer on the share's roster, so the link was not sent.";
      }
      return null;
    }
    case "awake": {
      const found = lookupShare(change.shareId);
      if (!found.ok) {
        return found.message;
      }
      if (found.share.localSessionKey !== chat || found.share.state !== "active") {
        return "That share is not live in this chat.";
      }
      const nameProblem = shareNameProblemFor(change.shareName, found.share.name);
      if (nameProblem) {
        return nameProblem;
      }
      if (change.sender !== "anyone") {
        const member = findShareRosterMemberByKey(found.share.localId, change.sender.instanceKey);
        if (!member || member.isSelf) {
          return "Always names a member of this share, or anyone in it.";
        }
      }
      return null;
    }
  }
}

/**
 * A card about a share acts only on a share the asking chat owns (security
 * code review, note 20): the change names a share by id, and an approval must
 * never reach another chat's share, whatever the card's text said. An `agent`
 * kind share has no chat and is decided by the service's own checks.
 */
function ownedByAskingChat(shareId: string, sessionKey: string, mode: "add" | "update"): void {
  const share = ensure(lookupShare(shareId)).share;
  const problem = ownershipProblemFor(share, sessionKey, mode);
  if (problem) {
    throw new Error(problem);
  }
}

/** The service's answer, or its refusal's words thrown for the operator's card. */
function ensure<T extends object>(result: ({ ok: true } & T) | ShareRefusal): { ok: true } & T {
  if (!result.ok) {
    throw new Error(result.message);
  }
  return result;
}

async function invite(
  authority: ShareAuthority,
  change: Extract<ShareRequestChange, { action: "invite" }>,
  sessionKey: string,
): Promise<PermissionRequestApplied> {
  const share = ensure(lookupShare(change.shareId)).share;
  if (share.role !== "owner" || share.localSessionKey !== sessionKey) {
    throw new Error("Only the owner's chat can hand on this share's link.");
  }
  const link = ensure(deriveShareLink(share, authority, resolveA2aExpectedOrigin())).link;
  const via = ensure(lookupShare(change.to.shareId)).share;
  if (via.localSessionKey !== sessionKey) {
    throw new Error("That member's share is not in this chat, so the link was not sent.");
  }
  const member = getShareRosterMember(via.localId, change.to.participantId);
  if (!member || member.isSelf) {
    throw new Error("That member is no longer on the share's roster, so the link was not sent.");
  }
  const sent = await postShareVerb(via.localId, member.participantId, "message", {
    v: SHARE_WIRE_VERSION,
    messageId: randomUUID(),
    text: `The link to join the share ${JSON.stringify(share.name)}: ${link} . Whoever pastes it into their own Arc asks to join, and the owner approves each ask.`,
    chain: newShareChain(),
    rosterNumber: via.rosterNumber,
    sentAt: Date.now(),
  });
  if (!sent.ok) {
    throw new Error(`The link could not be delivered to ${change.to.name} (${sent.reason}); nothing was changed.`);
  }
  return { outcomeData: { invited: { shareId: change.to.shareId, participantId: change.to.participantId } } };
}

/** Join another installation's chat from the chat that asked, with the link held for this card. */
async function joinChat(
  authority: ShareAuthority,
  change: Extract<ShareRequestChange, { action: "ask" }>,
  link: string,
  sessionKey: string,
): Promise<PermissionRequestApplied> {
  const parsed = parseShareLink(link);
  if (!parsed.ok || parsed.link.hostAgentId === undefined) {
    throw new Error("The link this request was about is not a chat invite's link, so nothing was joined. Ask again.");
  }
  const joined = ensure(
    await joinChatShare(authority, {
      link: parsed.link,
      sessionKey,
      agentId: change.agentId,
      agentDisplayName: change.agentName,
      // It continues the asking chat's work: the more outside of its latest
      // run's origin and its own (`agents/turn-origin.ts`).
      provenance: {
        kind: "inter_session",
        sourceSessionKey: sessionKey,
        sourceTool: SHARE_TOOL_NAME,
        ...turnProvenanceStamp(reportTurnFor({ sessionKey })),
      },
    }),
  );
  return {
    outcomeData: {
      joined: { importedAgentId: joined.importedAgentId, ...(joined.agentName ? { agentName: joined.agentName } : {}) },
    },
  };
}

/** The `share` arm of `host.apply`. */
export async function applyShareRequest(
  record: PermissionRequestRecord,
  change: ShareRequestChange,
  approval: PermissionRequestApproval = {},
): Promise<PermissionRequestApplied> {
  const authority: ShareAuthority = {
    kind: "decision",
    requestId: record.id,
    approvedByOperator: approval.byOperator === true && record.operatorGaveLink === true && !record.promptedBy,
  };
  const sessionKey = sessionOf(record);
  switch (change.action) {
    case "create": {
      if (change.shareKind === "readonly") {
        // A read-only copy of the chat that asked: its link is the copy box's value, never the agent's text.
        const made = ensure(
          await createReadonlyShare(authority, {
            sessionKey,
            expiresInDays: change.expiresInDays,
            operatorLabel: change.operatorLabel,
            live: change.live,
          }),
        );
        return {
          outcomeData: {
            shareId: made.view.shareId,
            ...(made.link ? { copy: { kind: "share_link", value: made.link } } : {}),
          },
        };
      }
      if (change.shareKind === "agent") {
        // A public link of a sandboxed agent (fold's arm, D29): its address is the copy box's value.
        const opened = ensure(
          await createShare(authority, { kind: "agent", agentId: change.agentId, terms: change.terms, documents: [] }),
        );
        return {
          outcomeData: {
            shareId: opened.share.shareId,
            ...(opened.link ? { copy: { kind: "open_address", value: opened.link } } : {}),
          },
        };
      }
      const created = ensure(
        await createShare(authority, {
          sessionKey,
          kind: "files",
          name: change.name,
          documents: tabsStillShowing(sessionKey, change.documents),
          expiresInDays: change.expiresInDays,
        }),
      );
      return {
        outcomeData: {
          shareId: created.share.shareId,
          ...(created.link ? { copy: { kind: "share_link", value: created.link } } : {}),
        },
      };
    }
    case "add":
      ownedByAskingChat(change.shareId, sessionKey, "add");
      ensure(
        await addShareDocuments(authority, {
          shareId: change.shareId,
          tabs: tabsStillShowing(sessionKey, change.documents),
        }),
      );
      return;
    case "invite":
      return await invite(authority, change, sessionKey);
    case "ask": {
      const link = takeShareAskLink(record.id);
      if (!link || shareAskLinkDigest(link) !== change.linkDigest) {
        throw new Error("The link this request was about is no longer held, so nothing was asked. Ask again.");
      }
      if (change.linkKind === "chat") {
        return await joinChat(authority, change, link, sessionKey);
      }
      const asked = ensure(
        await askToJoin(authority, {
          link,
          agentId: change.agentId,
          sessionKey,
          ...(change.from ? { claimedSender: change.from } : {}),
        }),
      );
      return { outcomeData: { shareId: asked.share.shareId, ...(asked.alreadyAsked ? { alreadyAsked: true } : {}) } };
    }
    case "awake":
      ensure(
        await setShareChatAlways({
          authority,
          sessionKey,
          shareId: change.shareId,
          senderKey: change.sender === "anyone" ? "*" : change.sender.instanceKey,
          on: true,
        }),
      );
      return;
    case "update":
      ownedByAskingChat(change.shareId, sessionKey, "update");
      ensure(await updateShareSettings(authority, { shareId: change.shareId, patch: change.patch }));
      return;
    case "wake-limit":
      ensure(await setShareChatBudgetLimit({ authority, sessionKey, dailyWakeLimit: change.dailyWakeLimit }));
      return;
  }
}
