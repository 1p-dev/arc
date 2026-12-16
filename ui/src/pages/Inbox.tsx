import { useParams } from "react-router-dom";
import { InboxPage } from "@/components/inbox-unified/InboxSurfaces";
import { INBOX_TAB_SEGMENTS } from "@/components/inbox-unified/inbox-entry-seam";

/**
 * The Inbox page, from its sidebar row: `/inbox` (what needs you, then what happened), `/inbox/history`,
 * `/inbox/others` (Waiting on others) and `/inbox/<entry id>`. The same Inbox as the corner's panel.
 */
export default function Inbox() {
  const { segment } = useParams<{ segment?: string }>();
  if (segment === INBOX_TAB_SEGMENTS.history) return <InboxPage tab="history" entryId={null} />;
  if (segment === INBOX_TAB_SEGMENTS.others) return <InboxPage tab="others" entryId={null} />;
  return <InboxPage tab="waiting" entryId={segment ? segment : null} />;
}
