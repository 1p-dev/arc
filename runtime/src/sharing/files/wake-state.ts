/**
 * The wake card's state for one chat, as `shares.list { sessionKey }` returns it
 * under `wake` (private-repo/1p/plans/shared-documents/ D27, A16; findings 5, 9, 11 and 25):
 * one card per sender instance with what waits from it in each share, whether
 * it may wake this chat, and what holds a wake back; the chat's Always rows per
 * share; and its daily budget. Read-only.
 */

import { currentShareDayWindow } from "../budget.js";
import { listShareRoster } from "../store-roster.js";
import type { ShareRecord, ShareRosterMember } from "../store-rows.js";
import { listSharesForSession } from "../store.js";
import { readShareChatBudget, shareChatBudgetView, shareWakeDueFor } from "./budget-store.js";
import { shareFilesDeps } from "./deps.js";
import { waitingSendCounts } from "./sends-queries.js";
import { SHARE_WAKE_ANYONE, listShareWakeRows, readShareAlways } from "./wake-cards.js";

export type ShareWakeCard = {
  senderInstanceKey: string;
  sender: { name: string; installation: string | null; agentName: string; participantIds: string[] };
  sends: Array<{ shareId: string; shareName: string; filename: string; count: number }>;
  messages: number;
  since: number;
  /** True when this sender may wake the chat in a share its items came from. */
  always: boolean;
  /** Arrivals appended for the next turn rather than steered into the running one (finding 9). */
  heldForBoundary: number;
  held: null | { by: "minute"; dueAt: number } | { by: "day"; resetsAt: number } | { by: "trashed" };
};

export type ShareChatWakeState = {
  cards: ShareWakeCard[];
  /** Share ids with "anyone in this share" Always in this chat (finding 11). */
  alwaysAnyone: string[];
  /** Per share, the senders that wake this chat. */
  alwaysFor: Array<{ shareId: string; senderKey: string }>;
  budget: { used: number; limit: number | null; resetsAt: number | null };
  /** The chat runs on a coding harness: a share starts no turn in it. */
  harnessChat?: true;
};

/** The chat's live files shares, bound to it. */
export function liveSharesOfChat(sessionKey: string): ShareRecord[] {
  return listSharesForSession(sessionKey).filter(
    (share) => share.localSessionKey === sessionKey && share.state === "active",
  );
}

type CardBuilder = ShareWakeCard & { shareLocalIds: Set<string> };

function cardFor(cards: Map<string, CardBuilder>, member: ShareRosterMember, since: number): CardBuilder {
  let card = cards.get(member.keyId);
  if (!card) {
    card = {
      senderInstanceKey: member.keyId,
      sender: {
        name: member.profile.displayName,
        installation: member.profile.installation || null,
        agentName: member.agent.name,
        participantIds: [],
      },
      sends: [],
      messages: 0,
      since,
      always: false,
      heldForBoundary: 0,
      held: null,
      shareLocalIds: new Set(),
    };
    cards.set(member.keyId, card);
  }
  if (!card.sender.participantIds.includes(member.participantId)) {
    card.sender.participantIds.push(member.participantId);
  }
  card.since = Math.min(card.since, since);
  return card;
}

export function readShareChatWakeState(sessionKey: string, now: number = Date.now()): ShareChatWakeState | null {
  const shares = liveSharesOfChat(sessionKey);
  if (shares.length === 0) {
    return null;
  }
  const byLocalId = new Map(shares.map((share) => [share.localId, share]));
  const rosters = new Map(shares.map((share) => [share.localId, listShareRoster(share.localId)]));
  const memberBy = (shareLocalId: string, match: (member: ShareRosterMember) => boolean) =>
    rosters.get(shareLocalId)?.find((member) => !member.isSelf && match(member)) ?? null;
  const cards = new Map<string, CardBuilder>();
  const rows = listShareWakeRows(sessionKey).filter((row) => byLocalId.has(row.shareLocalId));
  for (const row of rows) {
    if (row.senderKey === SHARE_WAKE_ANYONE || row.waitingSince === null) {
      continue;
    }
    const member = memberBy(row.shareLocalId, (entry) => entry.keyId === row.senderKey);
    if (!member) {
      continue;
    }
    const card = cardFor(cards, member, row.waitingSince);
    card.messages += row.waitingMessages;
    card.shareLocalIds.add(row.shareLocalId);
  }
  for (const waiting of waitingSendCounts([...byLocalId.keys()])) {
    const share = byLocalId.get(waiting.shareLocalId);
    const member = memberBy(waiting.shareLocalId, (entry) => entry.participantId === waiting.senderParticipantId);
    if (!share || !member) {
      continue;
    }
    const card = cardFor(cards, member, waiting.since);
    card.sends.push({
      shareId: share.shareId,
      shareName: share.name,
      filename: waiting.filename,
      count: waiting.count,
    });
    card.shareLocalIds.add(waiting.shareLocalId);
  }
  const budget = readShareChatBudget(sessionKey);
  const window = currentShareDayWindow(budget, now);
  const spent = budget.dayLimit !== null && window.startedAt !== null && window.count >= budget.dayLimit;
  const paused = shareFilesDeps().isChatPaused(sessionKey);
  const dueAt = shareWakeDueFor(sessionKey);
  const result: ShareWakeCard[] = [];
  for (const card of cards.values()) {
    card.always = [...card.shareLocalIds].some((localId) =>
      readShareAlways(sessionKey, localId, card.senderInstanceKey),
    );
    if (card.always) {
      card.held = paused
        ? { by: "trashed" }
        : spent && window.startedAt !== null
          ? { by: "day", resetsAt: window.startedAt + 24 * 60 * 60 * 1000 }
          : dueAt !== null
            ? { by: "minute", dueAt }
            : null;
    }
    const { shareLocalIds: _ids, ...view } = card;
    result.push(view);
  }
  const alwaysAnyone: string[] = [];
  const alwaysFor: Array<{ shareId: string; senderKey: string }> = [];
  for (const row of rows) {
    const share = byLocalId.get(row.shareLocalId);
    if (!share || !row.always) {
      continue;
    }
    if (row.senderKey === SHARE_WAKE_ANYONE) {
      alwaysAnyone.push(share.shareId);
    } else {
      alwaysFor.push({ shareId: share.shareId, senderKey: row.senderKey });
    }
  }
  return {
    cards: result.toSorted((a, b) => a.since - b.since),
    alwaysAnyone,
    alwaysFor,
    budget: shareChatBudgetView(sessionKey, now),
    ...(shareFilesDeps().isHarnessChat(sessionKey) ? { harnessChat: true as const } : {}),
  };
}
