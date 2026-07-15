import { Loader2, Volume2 } from "lucide-react";

import { cn } from "@/lib/utils";
import { ComposerActionTooltip } from "./ComposerActionTooltip";

interface SpeakBackButtonProps {
  enabled: boolean;
  pending: boolean;
  onChange: (enabled: boolean) => void;
}

/** Speak-back mode toggle for the composer's normal action row. */
export function SpeakBackButton({ enabled, pending, onChange }: SpeakBackButtonProps) {
  return (
    <ComposerActionTooltip
      icon={<Volume2 className="h-4 w-4" />}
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
        {pending ? (
          <Loader2 className="h-4 w-4 animate-spin" />
        ) : (
          <Volume2 className="h-4 w-4" />
        )}
      </button>
    </ComposerActionTooltip>
  );
}
