// A telephone caller's words in the chat. The caller is a third party on the
// line, not the operator and not the agent, so the row is its own thing: it
// takes the assistant message's frame (AssistantMessage.tsx: the 32px avatar
// slot outdented from the reading column on desktop and inline on mobile, the
// same name row, the same drop to the first bubble) so the phone glyph sits
// exactly where the agent's avatar sits, but wears the live-voice tint and
// the label the model sees ("Caller (<number>)", the runtime's
// formatCallerLabel) rather than the operator's card bubble.

import { useContext } from "react";
import { Phone } from "lucide-react";
import { CompactLayoutContext } from "@/components/assistant-ui/thread/contexts";
import { formatCallerLabel } from "@/lib/telephony-calls";

/** The agent avatar's box (AssistantMessage renderSenderAvatar), with the phone glyph in it. */
function CallerGlyph({ className }: { className: string }) {
  return (
    <span
      aria-hidden="true"
      data-caller-glyph
      className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[hsl(var(--brand-icon)/0.12)] text-brand-icon ring-2 ring-card shadow-sm ${className}`}
    >
      <Phone className="h-4 w-4" strokeWidth={2.25} />
    </span>
  );
}

export function CallerEntryBubble({ from, text }: { from?: string; text: string }) {
  // Squeezed side-chat (next to a wide preview): the assistant drops its
  // avatar there and keeps the name; the caller row does the same.
  const squeezed = useContext(CompactLayoutContext);
  const words = text.trim();
  if (!words) return null;
  const label = formatCallerLabel(from);
  return (
    <div className="flex items-start gap-3" data-caller-entry="true">
      {!squeezed && <CallerGlyph className="hidden md:flex mt-3 -ml-11" />}
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 pt-3 pb-1 md:hidden">
          {!squeezed && <CallerGlyph className="" />}
          <span className="text-xs font-semibold leading-tight tracking-tight text-brand-icon">{label}</span>
        </div>
        <div
          data-caller-label
          className="hidden text-xs font-semibold leading-tight pt-3 tracking-tight text-brand-icon md:block"
        >
          {label}
        </div>
        <div className="text-foreground text-base">
          <p className="mt-1.5 max-w-[95vw] whitespace-pre-wrap break-words rounded-lg rounded-tl-sm border border-[hsl(var(--brand-icon)/0.25)] bg-[hsl(var(--brand-icon)/0.06)] px-3.5 py-2 leading-relaxed sm:max-w-[80%]">
            {words}
          </p>
        </div>
      </div>
    </div>
  );
}
