import { FoldVertical } from "lucide-react";

/**
 * Sentinel placed in the streaming overlay's text while `/compact` runs.
 * AssistantMessage detects it and renders {@link CompactionRunningIndicator}
 * instead of the raw text. Kept as a single token so it never collides with
 * real assistant prose.
 */
export const OC_COMPACTING_SENTINEL = "[[oc:compacting]]";

/**
 * Animated in-progress widget shown while a `/compact` command runs. The UI
 * sets the {@link OC_COMPACTING_SENTINEL} on the streaming message for the
 * command's duration; AssistantMessage swaps that for this widget. It animates
 * while the message is present and stops the instant the run completes (the
 * streaming overlay is cleared and the real "Compacted" reply lands).
 */
export function CompactionRunningIndicator() {
  return (
    <div className="my-1 inline-flex items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2">
      <FoldVertical className="h-4 w-4 shrink-0 text-muted-foreground animate-pulse" />
      <span className="text-sm text-muted-foreground">Compacting the conversation</span>
      <span className="flex items-center gap-1" aria-hidden="true">
        <span className="block h-1 w-1 rounded-full bg-muted-foreground/60 animate-thinking-1" />
        <span className="block h-1 w-1 rounded-full bg-muted-foreground/60 animate-thinking-2" />
        <span className="block h-1 w-1 rounded-full bg-muted-foreground/60 animate-thinking-3" />
      </span>
    </div>
  );
}
