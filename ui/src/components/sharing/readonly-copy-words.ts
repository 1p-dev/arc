/**
 * A read-only copy's words for the Share dialog and the Sharing page: when it
 * was taken, what it holds, how often it was read and how long its link
 * works. Pure, so the words are pinned without a page.
 */

import type { ReadonlyCopySettings } from "@/gateway/sharesApi";
import type { ShareView } from "./share-types";

/** A new copy's settings and expiry, held by the dialog for the panel and its footer. */
export type ReadonlyCopyDraft = { settings: ReadonlyCopySettings; expiresInDays: number | null };

export const EMPTY_READONLY_DRAFT: ReadonlyCopyDraft = {
  settings: { includeToolDetails: false, operatorLabel: "name", live: false, access: "anyone", includeFiles: false, files: null },
  expiresInDays: null,
};

/** The line under Copy or Live, as the dialog and the page say it. */
export const READONLY_LIVE_LINE = "Live: new messages appear here as the chat goes on.";
export const READONLY_COPY_LINE = "A snapshot of the chat as it is now. Update copy takes a new one.";

/** Who may open it, as the dialog, the row and the page say it. */
export const READONLY_ACCESS_WORDS: Readonly<Record<"anyone" | "signed_in", string>> = {
  anyone: "Anyone with the link",
  signed_in: "Only people signed in to this instance",
};

function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function when(at: number): string {
  return new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(
    new Date(at),
  );
}

/** "Copied 15 Nov, 14:02 · 12 messages · 3 views · No expiry". */
export function readonlyCopyFacts(copy: ShareView, now: number): string {
  const slot = copy.readonlyCopy;
  const parts = [
    slot?.live ? (slot.takenAt ? `Live, updated ${when(slot.takenAt)}` : "Live") : slot?.takenAt ? `Copied ${when(slot.takenAt)}` : "Copied",
    count(slot?.messages ?? 0, "message", "messages"),
    count(slot?.views ?? 0, "view", "views"),
    copy.expiresAt === null ? "No expiry" : copy.expiresAt <= now ? "Expired" : `Link works until ${when(copy.expiresAt)}`,
  ];
  return parts.join(" · ");
}
