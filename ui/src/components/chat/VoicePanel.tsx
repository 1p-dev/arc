// The voice panel: one construction for words that went through the phone
// line in either direction. A left accent bar, a small-caps label with its
// icon at the top, the words below, the full width of the reading column.
// SmartText wears it in the agent's indigo for a spoken [[e:say]] block
// ("Spoken"); CallerEntryBubble wears it in the palette's orange accent for
// the caller's words ("Caller +44 ..."). One component, so the two cannot
// drift into parallel styles.

import type { HTMLAttributes, ReactNode } from "react";
import { cn } from "@/lib/utils";

export type VoicePanelTone = "spoken" | "caller";

/** Shape and construction, shared by every tone. Exported for the tests that pin the parity. */
export const VOICE_PANEL_FRAME_CLASSES = "my-1.5 flex gap-2 rounded-md border-l-2 pl-2.5 pr-3 py-1.5";
export const VOICE_PANEL_ICON_CLASSES = "h-3.5 w-3.5 shrink-0 mt-1";
export const VOICE_PANEL_LABEL_CLASSES = "block text-[10px] font-semibold uppercase leading-none tracking-wide";
export const VOICE_PANEL_TEXT_CLASSES = "mt-1 text-[15px] leading-relaxed text-foreground/90 min-w-0";

const TONES: Record<VoicePanelTone, { panel: string; icon: string; label: string }> = {
  // The agent's indigo, exactly as VoiceQuote has always worn it.
  spoken: {
    panel: "border-brand-icon/50 bg-brand-icon/5",
    icon: "text-brand-icon/80",
    label: "text-brand-icon/80",
  },
  // The other party. --accent-orange is the palette's own accent chip
  // (styles/figma-tokens.css), one value in both themes and warm against the
  // agent's indigo. The bar, the icon and the tint carry it; the label text
  // stays in the foreground tone because orange-500 on a white card does not
  // reach small-text contrast.
  caller: {
    panel: "border-[hsl(var(--accent-orange)/0.6)] bg-[hsl(var(--accent-orange)/0.07)]",
    icon: "text-[hsl(var(--accent-orange))]",
    label: "text-foreground/75",
  },
};

export function VoicePanel({
  tone,
  icon,
  label,
  detail,
  children,
  className,
  ...rest
}: {
  tone: VoicePanelTone;
  /** The glyph beside the label; sized by the panel, coloured by the tone. */
  icon: ReactNode;
  /** The small-caps label ("Spoken", "Caller"). */
  label: string;
  /** Text after the label in the same small type but not small-capped (the caller's number). */
  detail?: string;
  children: ReactNode;
} & HTMLAttributes<HTMLDivElement>) {
  const toneClasses = TONES[tone];
  return (
    <div {...rest} data-voice-panel={tone} className={cn(VOICE_PANEL_FRAME_CLASSES, toneClasses.panel, className)}>
      <span aria-hidden="true" className={cn(VOICE_PANEL_ICON_CLASSES, toneClasses.icon)}>
        {icon}
      </span>
      <div className="min-w-0 flex-1">
        <span className={cn(VOICE_PANEL_LABEL_CLASSES, toneClasses.label)}>
          {label}
          {/* A real space, not only a margin: "Caller +44 ..." is two words to a screen reader too. */}
          {detail ? (
            <>
              {" "}
              <span className="ml-1 normal-case tracking-normal">{detail}</span>
            </>
          ) : null}
        </span>
        <p className={VOICE_PANEL_TEXT_CLASSES}>{children}</p>
      </div>
    </div>
  );
}
