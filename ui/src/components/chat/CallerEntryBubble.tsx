// A telephone caller's words in the chat. The caller is a third party on the
// line, not the operator and not the agent, so the row is its own thing: left
// aligned under a phone glyph, labelled the way the model sees it ("Caller
// (<number>)", the runtime's formatCallerLabel), in the live-voice tint the
// call cards use rather than the operator's card bubble.

import { Phone } from "lucide-react";
import { formatCallerLabel } from "@/lib/telephony-calls";

export function CallerEntryBubble({ from, text }: { from?: string; text: string }) {
  const words = text.trim();
  if (!words) return null;
  const label = formatCallerLabel(from);
  return (
    <div className="my-2 flex items-start gap-2.5" data-caller-entry="true">
      <span
        aria-hidden="true"
        className="mt-4 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[hsl(var(--brand-icon)/0.12)] text-brand-icon"
      >
        <Phone className="h-3.5 w-3.5" strokeWidth={2.25} />
      </span>
      <div className="min-w-0 max-w-[95vw] sm:max-w-[80%]">
        <div className="mb-0.5 text-[11px] font-semibold leading-tight tracking-tight text-brand-icon">{label}</div>
        <p className="whitespace-pre-wrap break-words rounded-lg rounded-tl-sm border border-[hsl(var(--brand-icon)/0.25)] bg-[hsl(var(--brand-icon)/0.06)] px-3.5 py-2 text-base leading-relaxed text-foreground">
          {words}
        </p>
      </div>
    </div>
  );
}
