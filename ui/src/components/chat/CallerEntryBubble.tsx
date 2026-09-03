// A telephone caller's words in the chat: the voice panel the agent's spoken
// words wear (components/chat/VoicePanel.tsx), in the other party's colour,
// labelled "Caller" with the phone glyph and the number the model is told
// (the runtime's formatCallerLabel wording). The panel carries the identity,
// so there is no separate name row; the phone glyph still sits in the agent
// avatar's slot (AssistantMessage.tsx: the 32px ring-2 circle outdented from
// the reading column on desktop, dropped in the squeezed side-chat) so the
// avatar column stays consistent down the thread.

import { useContext } from "react";
import { Phone } from "lucide-react";
import { CompactLayoutContext } from "@/components/assistant-ui/thread/contexts";
import { VoicePanel } from "@/components/chat/VoicePanel";
import { callerNumberLabel } from "@/lib/telephony-calls";

/** The agent avatar's box (AssistantMessage renderSenderAvatar), with the phone glyph in the caller's colour. */
function CallerGlyph({ className }: { className: string }) {
  return (
    <span
      aria-hidden="true"
      data-caller-glyph
      className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[hsl(var(--accent-orange)/0.12)] text-[hsl(var(--accent-orange))] ring-2 ring-card shadow-sm ${className}`}
    >
      <Phone className="h-4 w-4" strokeWidth={2.25} />
    </span>
  );
}

export function CallerEntryBubble({ from, text }: { from?: string; text: string }) {
  // Squeezed side-chat (next to a wide preview): the assistant drops its
  // avatar there and keeps going; the caller row does the same.
  const squeezed = useContext(CompactLayoutContext);
  const words = text.trim();
  if (!words) return null;
  return (
    <div className="flex items-start gap-3" data-caller-entry="true">
      {/* mt-1.5 lines the glyph up with the panel's own top margin, the way the
          agent's avatar (mt-3) lines up with its name row (pt-3). */}
      {!squeezed && <CallerGlyph className="hidden md:flex mt-1.5 -ml-11" />}
      <div className="min-w-0 flex-1 text-base text-foreground">
        <VoicePanel
          tone="caller"
          icon={<Phone className="h-3.5 w-3.5" strokeWidth={2.25} />}
          label="Caller"
          detail={callerNumberLabel(from)}
        >
          {words}
        </VoicePanel>
      </div>
    </div>
  );
}
