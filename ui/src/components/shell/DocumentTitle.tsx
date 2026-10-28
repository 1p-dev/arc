import { useEffect } from "react";
import { useLocation } from "react-router-dom";
import { chatTitleOrDefault } from "@/components/session-helpers";
import { useSiteSettings } from "@/contexts/SiteSettingsContext";
import { sessionKeyFromChatPath } from "@/lib/chat-routes";
import { documentTitle } from "@/lib/document-title";
import { useSessionIndexEntry } from "@/gateway/sessionIndexReadCache";

/**
 * The one writer of `document.title`. It sits just inside the router, above
 * the sign-in and setup gates, so every route gets a title, and it reads the
 * open chat from the URL rather than the session context, which lives below
 * those gates. The chat's row comes from the same read cache the chat's Info
 * button uses, so naming the tab costs no extra request.
 */
export function DocumentTitle() {
  const { pathname } = useLocation();
  const { settings } = useSiteSettings();
  const entry = useSessionIndexEntry(sessionKeyFromChatPath(pathname));
  const chatTitle = entry ? chatTitleOrDefault(entry.title, entry.pinLabel) : null;
  const title = documentTitle({ instanceName: settings.siteName, pathname, chatTitle });

  useEffect(() => {
    if (title !== null) document.title = title;
  }, [title]);

  return null;
}
