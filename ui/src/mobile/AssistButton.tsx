import { MessageSquareText } from "lucide-react";

import { ShellTouchReach } from "@/components/shell/corner-segments";
import { useSiteAssist } from "@/site-assist/SiteAssistContext";
import { usePhoneAssistAvailable } from "@/site-assist/phone-assist";

/**
 * The page's assistant on a phone (private-repo/1p/plans/mobile-shell/, section 04, Frank 2026-11-15): one round
 * button at the right of the top row, before the bell, on every page that has an assistant. It opens the assistant's
 * chat as a full-height sheet (SiteAssistPanel), which a swipe down, its close, a press outside or the phone's Back
 * closes; the strip of two tabs, the page's name and Chat, is gone, so a page shows at most one strip of tabs, its own.
 */
export function AssistButton() {
  const { isOpen, open, close, activeDefinition } = useSiteAssist();
  const available = usePhoneAssistAvailable();
  if (!available) return null;
  return (
    <button
      type="button"
      data-phone-assist-button
      aria-label={`Ask about ${activeDefinition.title}`}
      aria-expanded={isOpen}
      aria-haspopup="dialog"
      onClick={isOpen ? close : open}
      className="shell-backed pointer-events-auto relative flex h-8 w-8 items-center justify-center rounded-full [corner-shape:round] bg-card text-muted-foreground shadow-raised transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background aria-expanded:text-foreground"
    >
      <MessageSquareText className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
      <ShellTouchReach />
    </button>
  );
}
