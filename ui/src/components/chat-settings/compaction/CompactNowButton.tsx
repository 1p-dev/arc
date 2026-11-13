import { FoldVertical, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";

/**
 * "Compact now", the tab's one action, so it takes the primary fill at the house's compact size. While a compaction
 * shows, the button says so and takes no second press. It is `aria-disabled` and not `disabled`, so keyboard focus
 * stays on it through the press instead of dropping to the page; it greys with the muted tones, never `opacity`.
 */
export function CompactNowButton({ busy, onPress }: { busy: boolean; onPress: () => void }) {
  return (
    <Button
      type="button"
      className="h-8 shrink-0 gap-2 px-3 text-xs aria-disabled:cursor-not-allowed aria-disabled:bg-muted aria-disabled:text-muted-foreground aria-disabled:hover:bg-muted"
      aria-disabled={busy || undefined}
      onClick={() => {
        if (!busy) onPress();
      }}
    >
      {busy ? (
        <Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" />
      ) : (
        <FoldVertical aria-hidden="true" className="h-3.5 w-3.5" />
      )}
      {busy ? "Compacting…" : "Compact now"}
    </Button>
  );
}
