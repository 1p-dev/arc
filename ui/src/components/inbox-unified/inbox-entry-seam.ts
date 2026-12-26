import type { HistoryRow, WaitingRow } from "@/lib/inbox/inbox-model";
import type { InboxView } from "@/lib/inbox/useInboxList";

/**
 * Where an open entry is drawn: the Inbox (page, panel or phone sheet) keeps its own top bar (back, the entry's
 * title, Sound, Desk/Sleep, expand, close), so moving between the list and an entry moves nothing, and hands the
 * area under it to the entry view. The view fills that area (`flex min-h-0 flex-1 flex-col`).
 */
export type InboxEntryForm = "panel" | "page" | "phone";

export type InboxEntryViewProps = {
  entryId: string;
  /** All projects: the entry is read through the instance-wide twins (`operator.inboxThreadAll`). */
  allProjects: boolean;
  /** The list the entry was opened from. Waiting on others is read-only (no answer bar; Dismiss kept). */
  from: InboxView;
  /** The list's latest row for it, when the list has one (a deep link may open before the list has read it). */
  row: WaitingRow | HistoryRow | null;
  form: InboxEntryForm;
  /** Back to the list (the top bar's back button calls this too). */
  onBack: () => void;
  /** The entry changed (read, answered, dismissed, replied, marked unread): the list reads again. */
  onChanged: () => void;
  /** The entry's title for the top bar, once the entry has read it. */
  onTitle: (title: string) => void;
  /**
   * The entry was settled while open (a choice, Dismiss, or closed elsewhere): the Inbox opens the next entry that
   * waits for him, or goes back to the list after the last. A typed reply that leaves it waiting is not a settle.
   */
  onSettled?: () => void;
};

/** The Inbox's routes. `history` and `others` are tab names, never entry ids. */
export const INBOX_PATH = "/inbox";
export const INBOX_TAB_SEGMENTS = { history: "history", others: "others" } as const;

export function inboxPathFor(params: { tab?: InboxView; entryId?: string | null }): string {
  if (params.entryId) return `${INBOX_PATH}/${encodeURIComponent(params.entryId)}`;
  if (params.tab === "history") return `${INBOX_PATH}/${INBOX_TAB_SEGMENTS.history}`;
  if (params.tab === "others") return `${INBOX_PATH}/${INBOX_TAB_SEGMENTS.others}`;
  return INBOX_PATH;
}

/** Whether a path is an open entry's page (`/inbox/<entry>`), not a list's (`/inbox`, `/inbox/history`, `/inbox/others`). */
export function isInboxEntryPath(pathname: string): boolean {
  if (!pathname.startsWith(`${INBOX_PATH}/`)) return false;
  const segment = pathname.slice(INBOX_PATH.length + 1).replace(/\/+$/, "");
  return segment !== "" && !segment.includes("/") && segment !== INBOX_TAB_SEGMENTS.history && segment !== INBOX_TAB_SEGMENTS.others;
}
