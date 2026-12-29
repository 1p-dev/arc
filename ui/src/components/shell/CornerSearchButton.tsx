import { Search } from "lucide-react";
import { cn } from "@/lib/utils";
import { SEGMENT_ICON_CLASS, SEGMENT_ICON_STROKE, ShellTouchReach } from "./corner-segments";
import { shellSearchShortcutLabel } from "./useShellSearch";

/**
 * The search entry at the left end of the status corner (operator, 2026-10-27,
 * B75): it moved here from the sidebar's title row when the project selector
 * took that row. A 32px circle on the floating row's surface, as the bell is.
 * The new-chat page has the centred launcher pill instead while there is room
 * for it, so Layout leaves this out there (B6).
 */
export function CornerSearchButton({ onOpen }: { onOpen: () => void }) {
  return (
    <button
      type="button"
      data-shell-corner-search
      onClick={onOpen}
      aria-label="Search"
      title={`Search (${shellSearchShortcutLabel()})`}
      className={cn(
        "relative flex shrink-0 items-center justify-center text-foreground transition-colors hover:bg-accent",
        "shell-float w-8",
      )}
    >
      <Search className={SEGMENT_ICON_CLASS} strokeWidth={SEGMENT_ICON_STROKE} aria-hidden="true" />
      <ShellTouchReach />
    </button>
  );
}
