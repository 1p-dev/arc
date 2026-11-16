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

/** What a share is, in two or three words: the first thing a row's meta line says. */
const KIND_WORDS: Record<ShareView["kind"], string> = {
  readonly: "Read-only copy",
  files: "Files",
  chat: "Chat invite",
  agent: "Public link",
};

function shortWhen(at: number): string {
  return new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(
    new Date(at),
  );
}

function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}

function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** Who shared it. The runtime keeps no creator on a share, so a copy (which has no owner profile) says "you". */
export function sharedByWords(share: Pick<ShareView, "ownerDisplayName" | "members">): string {
  const owner = share.members.find((member) => member.isOwner);
  if (!owner || owner.isSelf) return "you";
  return share.ownerDisplayName || "you";
}

/**
 * The one chip a row wears beside its title, or null. A live row needs no
 * "Active": being in the list says it. What is left to say is whether a copy
 * follows its chat, and the odd states of a share that still stands.
 */
export function shareRowChip(
  share: Pick<ShareView, "kind" | "state" | "readonlyCopy" | "agent" | "chat" | "ownerHost">,
  live: boolean,
): { text: string; tone: SharingTone } | null {
  if (!live) return { text: shareStateWords(share), tone: "neutral" };
  if (share.kind === "readonly") {
    return share.readonlyCopy?.live ? { text: "Live", tone: "success" } : { text: "Copy", tone: "neutral" };
  }
  if (share.kind === "agent" && share.agent?.state === "suspended") return { text: "Suspended", tone: "warning" };
  if (share.chat?.state === "used_up") return { text: "Used up", tone: "neutral" };
  return null;
}

/**
 * A row's meta line, as its parts: what it is, who shared it and when, then the
 * facts of its kind. It says only what is not the default, so it stays short:
 * an expiry only when there is one, "files excluded" only when a copy leaves
 * some of its chat's files out. The row joins the parts with a separator that
 * trails each one, so a wrap never starts a line with it.
 */
export function shareRowMetaParts(share: ShareView, now: number, live: boolean): string[] {
  const slot = share.readonlyCopy;
  const parts: Array<string | null> = [
    `${KIND_WORDS[share.kind]} by ${sharedByWords(share)}`,
    share.createdAt ? `shared ${shortWhen(share.createdAt)}` : null,
  ];
  if (share.kind === "readonly" && slot) {
    const taken = slot.takenAt;
    // A copy taken when it was made says nothing new; a Live one or an updated one says when it last followed.
    if (taken && (slot.live || !share.createdAt || Math.abs(taken - share.createdAt) > 60_000)) {
      parts.push(`${slot.live ? "updated" : "copied"} ${shortWhen(taken)}`);
    }
    parts.push(count(slot.messages, "message", "messages"), count(slot.views, "view", "views"));
    if (slot.files.some((file) => file.excluded)) parts.push("files excluded");
  } else if (share.kind === "files") {
    const others = share.members.filter((member) => !member.isSelf).length;
    parts.push(count(others, "member", "members"));
  } else if (share.kind === "chat" && share.chat) {
    parts.push(chatInviteUseWords(share.chat));
  } else if (share.kind === "agent" && share.agent) {
    parts.push(count(share.agent.counters.conversations, "conversation", "conversations"));
  }
  if (live && share.expiresAt !== null && share.expiresAt !== undefined) {
    parts.push(lowerFirst(shareExpiryWords(share.expiresAt, now)));
  }
  return parts.filter((part): part is string => Boolean(part));
}
