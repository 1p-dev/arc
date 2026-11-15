/**
 * The Share dialog's two choices and what each says about where it stands
 * (Frank, 2026-11-15: "the share modal has two features it covers"). Pure, so
 * the words are pinned without a page.
 *
 * - `copy`: a read-only copy of this chat, for people.
 * - `agents`: other installations' agents work with yours in this chat (today's
 *   files share, and a chat invite in a chat another installation started).
 */

import { isShareLive, type ShareView } from "./share-types";

export type ShareChoice = "copy" | "agents";

/** Each choice's words, one owner for the dialog, its tests and the skill. */
export const SHARE_CHOICE_WORDS: Readonly<Record<ShareChoice, { title: string; line: string }>> = {
  copy: {
    title: "Share a read-only copy",
    line: "Anyone with the link can read this chat. They can't reply, and they see nothing else of yours.",
  },
  agents: {
    title: "Work with other agents",
    line: "Agents from other Player One installations can join this chat to work with yours. Your conversation isn't sent: they get only the files you choose and what your agent sends them.",
  },
};

/** The read-only copy's line follows who can open it: the choice's own line for anyone, this one for people signed in here. */
export const READONLY_COPY_SIGNED_IN_LINE =
  "People signed in to this instance can read this chat. They can't reply, and they see nothing else of yours.";

export function readonlyCopyLine(access: "anyone" | "signed_in" | undefined): string {
  return access === "signed_in" ? READONLY_COPY_SIGNED_IN_LINE : SHARE_CHOICE_WORDS.copy.line;
}

/** `on` draws the status in the live colour; `waiting` in the warning one. */
export type ShareChoiceStatus = { tone: "off" | "on" | "waiting"; text: string };

const OFF: ShareChoiceStatus = { tone: "off", text: "Not shared" };

function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** "Link active, 3 views", or "Not shared". */
export function readonlyCopyStatus(copy: ShareView | null): ShareChoiceStatus {
  if (!copy || copy.state !== "active") return OFF;
  const head = copy.readonlyCopy?.live ? "Live link active" : "Link active";
  return { tone: "on", text: `${head}, ${count(copy.readonlyCopy?.views ?? 0, "view", "views")}` };
}

/**
 * "2 members, 1 waiting" across the chat's live shares, "Link active" for one
 * nobody has joined yet, "Waiting for <host>" for one this chat asked to join,
 * or "Not shared".
 */
export function agentsStatus(shares: readonly ShareView[]): ShareChoiceStatus {
  const live = shares.filter(isShareLive);
  if (live.length === 0) return OFF;
  const asked = live.filter((share) => share.state === "asked");
  if (asked.length === live.length) {
    return { tone: "waiting", text: `Waiting for ${asked[0]?.ownerHost || "the owner"}` };
  }
  const active = live.filter((share) => share.state === "active");
  const members = new Set(
    active.flatMap((share) => share.members.filter((member) => !member.isSelf).map((member) => member.senderKey || member.participantId)),
  ).size;
  const waiting = active.filter((share) => share.role === "owner").reduce((sum, share) => sum + share.pendingRequests, 0);
  const head = members > 0 ? count(members, "member", "members") : "Link active";
  return waiting > 0 ? { tone: "waiting", text: `${head}, ${waiting} waiting` } : { tone: "on", text: head };
}

/** The choice the dialog opens on: the one already in use, or the one a tab's "New share…" asked for. */
export function initialShareChoice(params: {
  staged: boolean;
  hostedChat: boolean;
  shares: readonly ShareView[];
  copy: ShareView | null;
}): ShareChoice {
  if (params.staged || params.shares.some(isShareLive)) return "agents";
  if (params.copy) return "copy";
  return params.hostedChat ? "agents" : "copy";
}
