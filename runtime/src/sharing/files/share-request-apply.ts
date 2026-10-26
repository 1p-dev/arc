/**
 * An approved `share` card, applied (planning/shared-documents D7, D8, L12;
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
 */

import { randomUUID } from "node:crypto";
import { resolveA2aExpectedOrigin } from "../../a2a/http/request-url.js";
import type { ShareDocumentPick, ShareRequestChange } from "../../canon/permission-requests-share.js";
import { readPanels } from "../../panels/store.js";
import type { PermissionRequestApplied, PermissionRequestRecord } from "../../permission-requests/registry.js";
import { shareAskLinkDigest, takeShareAskLink } from "../../permission-requests/share-ask-links.js";
import { postShareVerb } from "../client.js";
import { fileTabSource } from "../documents.js";
import { deriveShareLink } from "../link.js";
import { addShareDocuments, askToJoin, createShare, lookupShare, updateShareSettings } from "../service.js";
import { getShareRosterMember } from "../store-roster.js";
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
  const member = getShareRosterMember(via.localId, change.to.participantId);
  if (!member || member.isSelf) {
    throw new Error("That member is no longer on the share's roster, so the link was not sent.");
  }
  const sent = await postShareVerb(via.localId, member.participantId, "message", {
    v: SHARE_WIRE_VERSION,
    messageId: randomUUID(),
    text: `The link to join the share ${JSON.stringify(share.name)}: ${link} . Whoever pastes it into their own Player One asks to join, and the owner approves each ask.`,
    chain: newShareChain(),
    rosterNumber: via.rosterNumber,
    sentAt: Date.now(),
  });
  if (!sent.ok) {
    throw new Error(`The link could not be delivered to ${change.to.name} (${sent.reason}); nothing was changed.`);
  }
  return { outcomeData: { invited: { shareId: change.to.shareId, participantId: change.to.participantId } } };
}

/** The `share` arm of `host.apply`. */
export async function applyShareRequest(
  record: PermissionRequestRecord,
  change: ShareRequestChange,
): Promise<PermissionRequestApplied> {
  const authority: ShareAuthority = { kind: "decision", requestId: record.id };
  const sessionKey = sessionOf(record);
  switch (change.action) {
    case "create": {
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
      const asked = ensure(
        await askToJoin(authority, {
          link,
          agentId: change.agentId,
          sessionKey,
          ...(change.from ? { claimedSender: change.from } : {}),
        }),
      );
      return { outcomeData: { shareId: asked.share.shareId } };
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
      ensure(await updateShareSettings(authority, { shareId: change.shareId, patch: change.patch }));
      return;
    case "wake-limit":
      ensure(await setShareChatBudgetLimit({ authority, sessionKey, dailyWakeLimit: change.dailyWakeLimit }));
      return;
  }
}
