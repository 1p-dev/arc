import { useEffect, useState } from "react";
import { Loader2, Speech } from "lucide-react";

import { cn } from "@/lib/utils";
import { ComposerActionTooltip } from "./ComposerActionTooltip";

interface SpeakBackButtonProps {
  enabled: boolean;
  pending: boolean;
  onChange: (enabled: boolean) => void;
}

export const SPEAK_BACK_SPINNER_DELAY_MS = 100;

/** Speak-back mode toggle for the composer's normal action row. */
export function SpeakBackButton({ enabled, pending, onChange }: SpeakBackButtonProps) {
  const [pendingDelayElapsed, setPendingDelayElapsed] = useState(false);
  useEffect(() => {
    if (!pending) {
      setPendingDelayElapsed(false);
      return;
    }
    const timer = window.setTimeout(
      () => setPendingDelayElapsed(true),
      SPEAK_BACK_SPINNER_DELAY_MS,
    );
    return () => window.clearTimeout(timer);
  }, [pending]);
  const showPendingSpinner = pending && pendingDelayElapsed;

  return (
    <ComposerActionTooltip
      icon={<Speech className="h-4 w-4" />}
      title="Speak back"
      description="Have the agent read back replies automatically"
    >
      <button
        type="button"
        aria-label="Speak back"
        aria-pressed={enabled}
        disabled={pending}
        onClick={() => onChange(!enabled)}
        className={cn(
          "flex h-8 w-8 min-h-[36px] min-w-[36px] shrink-0 items-center justify-center rounded-full transition-colors sm:min-h-0 sm:min-w-0",
          "disabled:opacity-60",
          enabled
            ? "bg-primary text-primary-foreground hover:bg-primary/90"
            : "text-muted-foreground hover:bg-accent hover:text-foreground",
        )}
      >
        {showPendingSpinner ? (
          <Loader2 className="h-4 w-4 animate-spin" />
        ) : (
          <Speech className="h-4 w-4" />
        )}
      </button>
    </ComposerActionTooltip>
  );
}
