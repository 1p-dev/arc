import { useEffect, useRef } from "react";
import { useNavigate } from "react-router-dom";
import { closeInbox, useInboxPanelState } from "@/lib/inbox/inbox-open";
import { inboxPathFor } from "./inbox-entry-seam";

/**
 * On a phone, the Inbox sheet (`InboxPhoneSheet`) lives inside `ShellCorner` / `PhoneCorner`. Where the phone top row
 * has no corner — Admin pages (such as Alerts), offline reading mode, or full-screen chat previews — nothing listens
 * to `openInbox()`. This fallback routes any new `openInbox(entryId?)` call to the existing `/inbox` (or
 * `/inbox/<id>`) page, the same phone route apps already use (`app-open-actions.ts`), and clears the panel store so
 * the phone sheet does not also pop open after navigation.
 */
export function PhoneInboxRouteFallback({ hasPhoneSheet }: { hasPhoneSheet: boolean }) {
  const panel = useInboxPanelState();
  const navigate = useNavigate();
  const seenSeqRef = useRef(panel.seq);

  useEffect(() => {
    if (hasPhoneSheet) {
      seenSeqRef.current = panel.seq;
      return;
    }
    if (!panel.open) {
      seenSeqRef.current = panel.seq;
      return;
    }
    // A stale open state left behind when leaving a route that had a phone sheet: clear it without hijacking navigation.
    if (panel.seq === seenSeqRef.current) {
      closeInbox();
      return;
    }
    seenSeqRef.current = panel.seq;
    const target = inboxPathFor({ entryId: panel.entryId });
    closeInbox();
    navigate(target);
  }, [hasPhoneSheet, navigate, panel.entryId, panel.open, panel.seq]);

  return null;
}
