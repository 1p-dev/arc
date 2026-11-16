import type { ShareView } from "@/components/sharing/share-types";
import type { A2aChatInviteRow } from "@/lib/a2a-connections";
import type { ShareState } from "@/lib/sharing-vocabulary";

import type { SharingTone } from "./ConnectionsSection";

const STATE_WORDS: Record<ShareState, string> = {
  asked: "Waiting for its owner",
  active: "Active",
  refused: "Turned down",
  left: "You left",
  removed: "You were removed",
  ended: "Ended",
  expired: "Expired",
};

/** A share's state in words; an asked share names the host it waits on and never a share name (Q3). */
export function shareStateWords(share: Pick<ShareView, "state" | "ownerHost" | "chat">): string {
  // A live invite that has admitted every join it was made for takes no more.
  if (share.state === "active" && share.chat?.state === "used_up") {
    return "Used up";
  }
  if (share.state === "asked") {
    return share.ownerHost ? `Waiting for ${share.ownerHost}` : STATE_WORDS.asked;
  }
  return STATE_WORDS[share.state];
}

/**
 * The tone of a share's state badge: live is the success tone, waiting on
 * somebody else the warning tone, and everything that has stopped (ended,
 * left, expired, used up, turned down) the quiet neutral one.
 */
export function shareStateTone(share: Pick<ShareView, "state" | "chat">): SharingTone {
  if (share.state === "active") return share.chat?.state === "used_up" ? "neutral" : "success";
  if (share.state === "asked") return "warning";
  return "neutral";
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** When a live share runs out, in days, or that it does not. */
export function shareExpiryWords(expiresAt: number | null | undefined, now: number): string {
  if (expiresAt === null || expiresAt === undefined) return "No expiry";
  const days = Math.ceil((expiresAt - now) / DAY_MS);
  if (days <= 0) return "Expires today";
  return days === 1 ? "Expires tomorrow" : `Expires in ${days} days`;
}

/** Whether Copy link, Rotate and End still mean anything for an owned share. */
export function isOwnedShareLive(share: Pick<ShareView, "state">): boolean {
  return share.state === "active";
}

/** How many joins a chat invite has admitted, and of how many when it has a limit. */
export function chatInviteUseWords(chat: Pick<A2aChatInviteRow, "uses" | "maxUses">): string {
  if (chat.maxUses === undefined) {
    return `${chat.uses} ${chat.uses === 1 ? "join" : "joins"}, no limit`;
  }
  return `${chat.uses} of ${chat.maxUses} ${chat.maxUses === 1 ? "join" : "joins"} used`;
}
