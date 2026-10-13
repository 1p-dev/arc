import { PanelRight } from "lucide-react";
import { cn } from "@/lib/utils";
import { usePanelsToggle } from "@/lib/panels-toggle-store";
import { ShellTouchReach } from "@/components/shell/corner-segments";

const SHORTCUT_LABEL =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform) ? "⌘ \\" : "Ctrl + \\";

/**
 * The tabs' one toggle at the top right, the mirror of the sidebar's icon at
 * the top left (planning/panels ruling 31): a round item on the floating row's
 * surface, at the same spot whether the tabs are out, collapsed or not opened
 * yet. It hides the tabs on screen, brings collapsed ones back (their count on
 * it), or opens the Files tab. It replaces the flap on the divider, which sat
 * over the chat and moved with the divider.
 */
export function PanelsToggle() {
  const toggle = usePanelsToggle();
  if (!toggle) return null;
  const { mode, count, attention, onToggle } = toggle;
  const label = mode === "hide" ? "Hide the tabs" : mode === "show" ? `Show the tabs (${count})` : "Open the files";
  return (
    <button
      type="button"
      data-panels-toggle={mode}
      onClick={onToggle}
      aria-label={label}
      aria-expanded={mode === "hide"}
      title={`${label} (${SHORTCUT_LABEL})`}
      className={cn(
        "shell-float relative flex w-8 shrink-0 items-center justify-center text-muted-foreground transition-colors hover:bg-accent hover:text-foreground [corner-shape:round]",
        mode === "hide" && "text-foreground",
        attention === "discover" && "panel-nudge-pulse ring-2 ring-[hsl(var(--brand-icon))]/40",
        attention === "activity" && "panel-activity-flash",
      )}
    >
      <PanelRight className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
      {mode === "show" && count > 0 ? (
        <span
          aria-hidden="true"
          className="absolute -right-0.5 -top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-foreground px-1 text-[10px] font-semibold leading-none text-background tabular-nums [corner-shape:round]"
        >
          {count}
        </span>
      ) : null}
      <ShellTouchReach />
    </button>
  );
}
