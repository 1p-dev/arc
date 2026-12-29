import { COUNT_CIRCLE_FILL } from "@/lib/count-circle-tone";
import type { InboxListItem } from "./inbox-items";

/**
 * The Inbox's badge: the one place that works out its number, its colour and its words. The corner's icon and the
 * menu's Inbox row draw what this says (`InboxSourcesValue.badge`) and decide nothing themselves.
 *
 * - Something unread under Needs you: the alerts' red, with how many are unread.
 * - Nothing unread, but something still waits: the regular colour the other counts wear, with how many wait.
 * - Nothing waits, or nothing is known yet: no badge.
 *
 * It counts the rows the list draws, by the same `unread` that draws each row's dot, never the server's unread total:
 * that one also counts Updates, and would disagree with the dots.
 */
export type InboxBadgeTone = "unread" | "waiting";

export type InboxBadge = {
  tone: InboxBadgeTone;
  /** What the badge shows: the number, or "9+". */
  text: string;
  /** What a screen reader says after "Inbox": "2 unread, 5 waiting for you". */
  words: string;
};

/** Opaque fills, so the digits keep their sharp text on Windows (ClearType). */
export const INBOX_BADGE_FILL: Readonly<Record<InboxBadgeTone, string>> = {
  unread: "bg-destructive text-destructive-foreground",
  waiting: COUNT_CIRCLE_FILL,
};

const MAX_SHOWN = 9;

export function inboxBadgeOf(needsYou: readonly Pick<InboxListItem, "unread">[]): InboxBadge | null {
  const waiting = needsYou.length;
  if (waiting === 0) return null;
  const unread = needsYou.filter((item) => item.unread === true).length;
  const count = unread > 0 ? unread : waiting;
  const waitingWords = `${waiting} waiting for you`;
  return {
    tone: unread > 0 ? "unread" : "waiting",
    text: count > MAX_SHOWN ? `${MAX_SHOWN}+` : String(count),
    words: unread > 0 ? `${unread} unread, ${waitingWords}` : waitingWords,
  };
}
