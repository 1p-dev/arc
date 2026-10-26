/**
 * The words and the shares of one wake card, worked out from the wake state
 * and the chat's shares, with no drawing: what waits from one sender, which
 * shares Always would cover, and whether today's limit is spent.
 */

import type { ShareChatWakeState, ShareWakeCard } from "./share-sends-types";
import type { ShareView } from "./share-types";

/** "changes to lease.md (2) and notes.md" ; "a message" ; "3 messages". */
export function wakeCardWhat(card: ShareWakeCard): string {
  const byFile = new Map<string, number>();
  for (const send of card.sends) byFile.set(send.filename, (byFile.get(send.filename) ?? 0) + send.count);
  const files = [...byFile].map(([filename, count]) => (count > 1 ? `${filename} (${count})` : filename));
  const parts: string[] = [];
  if (files.length > 0) parts.push(`changes to ${files.join(", ")}`);
  if (card.messages === 1) parts.push("a message");
  else if (card.messages > 1) parts.push(`${card.messages} messages`);
  return parts.join(" and ");
}

/**
 * The shares Always would cover for this sender (finding 11: Always is per
 * share): every share a waiting send came from, and every live share of the
 * chat whose roster holds the sender, so words alone still name their share.
 */
export function wakeCardShareIds(card: ShareWakeCard, shares: readonly ShareView[]): string[] {
  const ids = new Set(card.sends.map((send) => send.shareId));
  for (const share of shares) {
    if (share.state !== "active") continue;
    if (share.members.some((member) => !member.isSelf && member.senderKey === card.senderKey)) ids.add(share.shareId);
  }
  return [...ids];
}

/** Today's woken-turn limit, when it is spent, else null (Wake now does not count against it, Q11). */
export function spentDailyLimit(wake: ShareChatWakeState, card: ShareWakeCard): number | null {
  const { used, limit } = wake.budget;
  if (card.held?.by === "day") return limit ?? used;
  return limit !== null && used >= limit ? limit : null;
}
