import { useEffect, useId, useState } from "react";
import { Keyboard } from "lucide-react";

import { cn } from "@/lib/utils";
import {
  detectShortcutPlatform,
  shortcutFromEvent,
  validateVoiceShortcut,
  voiceShortcutLabels,
  type VoiceShortcut,
} from "@/lib/voice-shortcut";

interface VoiceShortcutOptionProps {
  value: VoiceShortcut | null;
  onChange: (shortcut: VoiceShortcut | null) => void;
  className?: string;
  /** The Voice options dialog's row (`panel`, the default) or a Chat settings settings row (`rows`; VoiceOptionsBody). */
  layout?: "panel" | "rows";
}

const CAPTURE_PROMPT = "Press the key or chord…";

export function ShortcutKeycaps({ shortcut }: { shortcut: VoiceShortcut }) {
  const labels = voiceShortcutLabels(shortcut, detectShortcutPlatform());
  return (
    <span className="inline-flex flex-wrap items-center gap-1" data-testid="voice-shortcut-keycaps">
      {labels.map((label, index) => (
        <span key={`${index}-${label}`} className="inline-flex items-center gap-1">
          {index > 0 ? (
            <span aria-hidden data-testid="voice-shortcut-plus" className="text-xs text-muted-foreground">+</span>
          ) : null}
          <kbd className="inline-flex h-6 min-w-6 items-center justify-center rounded-md border border-border bg-muted px-1.5 font-sans text-xs font-medium text-foreground">
            {label}
          </kbd>
        </span>
      ))}
    </span>
  );
}

const actionButtonClass =
  "rounded-md px-2 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/**
 * The Shortcut row of the Voice options panel, in the same shape as the
 * toggle rows beside it: icon tile, title, description, then the binding as
 * key caps with Change and Clear underneath. Capture reads the next keydown
 * on the window in the capture phase and stops it there, so the panel does
 * not close on Escape and the live shortcut listener never sees the key
 * being rebound.
 */
export function VoiceShortcutOption({ value, onChange, className, layout = "panel" }: VoiceShortcutOptionProps) {
  const id = useId();
  const titleId = `${id}-title`;
  const [capturing, setCapturing] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);

  useEffect(() => {
    if (!capturing) return;
    const platform = detectShortcutPlatform();
    const handleKeyDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      if (event.key === "Escape") {
        setCapturing(false);
        setRefusal(null);
        return;
      }
      const shortcut = shortcutFromEvent(event);
      if (!shortcut) return;
      const verdict = validateVoiceShortcut(shortcut, platform);
      if (!verdict.ok) {
        setRefusal(verdict.reason ?? "That key cannot be used. Try another.");
        return;
      }
      onChange(shortcut);
      setRefusal(null);
      setCapturing(false);
    };
    window.addEventListener("keydown", handleKeyDown, { capture: true });
    return () => window.removeEventListener("keydown", handleKeyDown, { capture: true });
  }, [capturing, onChange]);

  const binding = (
    <span className="text-xs" data-testid="voice-shortcut-binding">
      {capturing ? (
        <span className="text-muted-foreground">{CAPTURE_PROMPT}</span>
      ) : value ? (
        <ShortcutKeycaps shortcut={value} />
      ) : (
        <span className="text-muted-foreground">Not set</span>
      )}
    </span>
  );
  const actions = (
    <span className="flex items-center gap-1">
      {capturing ? (
        <button
          type="button"
          onClick={() => { setCapturing(false); setRefusal(null); }}
          className={cn(actionButtonClass, "bg-muted/60 text-foreground hover:bg-muted")}
        >
          Cancel
        </button>
      ) : (
        <button
          type="button"
          onClick={() => { setRefusal(null); setCapturing(true); }}
          className={cn(actionButtonClass, "bg-muted/60 text-foreground hover:bg-muted")}
        >
          {value ? "Change" : "Set"}
        </button>
      )}
      {value && !capturing ? (
        <button
          type="button"
          onClick={() => { onChange(null); setRefusal(null); }}
          className={cn(actionButtonClass, "text-muted-foreground hover:bg-muted/60 hover:text-foreground")}
        >
          Clear
        </button>
      ) : null}
    </span>
  );
  const refusalLine = (
    <p
      role="status"
      className={cn("mt-1 text-xs leading-4 text-destructive", !refusal && "sr-only")}
      data-testid="voice-shortcut-refusal"
    >
      {refusal ?? ""}
    </p>
  );

  if (layout === "rows") {
    // A settings row: the name and what it does at the left, the binding and its buttons at the right.
    return (
      <div
        role="group"
        aria-labelledby={titleId}
        data-testid="voice-shortcut-option"
        data-voice-option-row
        className={cn("min-w-0 px-5 py-4", className)}
      >
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-6 gap-y-3">
          <div className="min-w-0 flex-1 basis-60">
            <span id={titleId} className="block text-sm font-medium leading-5 text-foreground">Shortcut</span>
            <span className="mt-0.5 block max-w-[30rem] text-xs leading-[18px] text-muted-foreground">
              Starts and stops dictation or voice notes from the keyboard.
            </span>
          </div>
          <div className="flex min-h-6 shrink-0 items-center gap-x-3" aria-live="polite">
            {binding}
            {actions}
          </div>
        </div>
        {refusalLine}
      </div>
    );
  }

  return (
    <div
      role="group"
      aria-labelledby={titleId}
      data-testid="voice-shortcut-option"
      className={cn("flex min-h-14 items-start gap-3 rounded-lg px-2 py-2", className)}
    >
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
        <Keyboard className="h-4 w-4" />
      </span>
      <div className="min-w-0 flex-1">
        <span id={titleId} className="block text-sm font-medium text-foreground">Shortcut</span>
        <span className="block text-xs leading-4 text-muted-foreground">
          Starts and stops dictation or voice notes from the keyboard.
        </span>

        <div className="mt-2 flex min-h-6 flex-wrap items-center gap-x-3 gap-y-1" aria-live="polite">
          {binding}
          {actions}
        </div>

        {refusalLine}
      </div>
    </div>
  );
}
