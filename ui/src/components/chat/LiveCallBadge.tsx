// The live telephone call glyph: a phone in the live-voice colour with a
// compositor-only pulse ring (`.live-call-pulse` in index.css). Two homes,
// one component: the sidebar chat row shows the glyph alone, the chat header
// shows it with a short label. It says one thing and says it once to a screen
// reader; the pulse is decoration on top of that.

import { Phone } from "lucide-react";
import { cn } from "@/lib/utils";

export const LIVE_CALL_BADGE_LABEL = "Live telephone call";

export function LiveCallBadge({ text, className }: { text?: string; className?: string }) {
  const glyph = (
    <span
      aria-hidden="true"
      className="live-call-pulse relative inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[hsl(var(--brand-icon)/0.12)]"
    >
      <Phone className="h-2.5 w-2.5" strokeWidth={2.5} />
    </span>
  );
  if (text) {
    return (
      <span
        data-live-call-badge
        className={cn("inline-flex shrink-0 items-center gap-1.5 text-brand-icon", className)}
      >
        {glyph}
        <span className="text-[11px] font-medium leading-none">{text}</span>
        <span className="sr-only">{`: ${LIVE_CALL_BADGE_LABEL.toLowerCase()}`}</span>
      </span>
    );
  }
  return (
    <span
      role="img"
      aria-label={LIVE_CALL_BADGE_LABEL}
      data-live-call-badge
      className={cn("inline-flex shrink-0 items-center text-brand-icon", className)}
    >
      {glyph}
    </span>
  );
}
