// A telephone caller's words in the chat, in the agent entry's exact shape:
// the identity row above (the phone glyph in the agent avatar's slot, then
// "Caller · <number>", or "Caller" when the number was withheld, in the
// agent's name-row classes, AssistantMessage.tsx), and below it the voice
// panel the agent's spoken words wear (components/chat/VoicePanel.tsx) in the
// other party's colour, with the same header, the waveform and "Spoken". The
// number lives in the identity row, the way the agent's name does, never
// inside the bubble. The turn itself is an ordinary user message the runtime
// stamped `senderLabel` on; UserMessage.tsx routes it here ahead of the
// operator bubble (lib/message-converter.ts lifts the stamp as `caller`).

import { useContext } from "react";
import { AudioLines, Phone } from "lucide-react";
import { CompactLayoutContext, OutboardAvatarsContext } from "@/components/assistant-ui/thread/contexts";
import { cn } from "@/lib/utils";
import { VoicePanel } from "@/components/chat/VoicePanel";
import { callerIdentityLabel } from "@/lib/telephony-calls";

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

export function CallerEntryBubble({ number, text }: { number?: string; text: string }) {
  // Squeezed side-chat (next to a wide preview): the assistant drops its
  // avatar there and keeps the name; the caller row does the same.
  const squeezed = useContext(CompactLayoutContext);
  // Room for the glyph outside the reading column (see OutboardAvatarsContext).
  const outboard = useContext(OutboardAvatarsContext);
  const words = text.trim();
  if (!words) return null;
  const identity = callerIdentityLabel(number);
  return (
    <div className="flex items-start gap-3" data-caller-entry="true">
      {!squeezed && outboard && <CallerGlyph className="hidden md:flex mt-3 -ml-11" />}
      <div className="min-w-0 flex-1">
        <div className={cn("flex items-center gap-2 pt-3 pb-1", outboard && "md:hidden")}>
          {!squeezed && <CallerGlyph className="" />}
          <span className="text-xs font-semibold text-foreground leading-tight tracking-tight">{identity}</span>
        </div>
        <div
          data-caller-label
          className={cn("hidden text-xs font-semibold text-foreground leading-tight pt-3 mb-1.5 tracking-tight", outboard && "md:block")}
        >
          {identity}
        </div>
        {/* The air under the identity row is added here rather than on the row
            (the telephony lane pins the row's pb-1); the desktop label carries
            its own mb-1.5. */}
        <div className={cn("text-foreground text-base mt-1", outboard && "md:mt-0")}>
          <VoicePanel tone="caller" icon={<AudioLines className="h-3.5 w-3.5" strokeWidth={2.25} />} label="Spoken">
            {words}
          </VoicePanel>
        </div>
      </div>
    </div>
  );
}
