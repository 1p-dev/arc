import { PanelLeft, PanelRight } from "lucide-react";
import { cn } from "@/lib/utils";
import { usePanelsToggle } from "@/lib/panels-toggle-store";
import { ShellTouchReach } from "@/components/shell/corner-segments";
import { SIDE_TOGGLE_CLASS } from "@/components/nav/side-toggle";

const SHORTCUT_LABEL =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform) ? "⌘ \\" : "Ctrl + \\";

/**
 * The tabs' one toggle at the top right, the mirror of the sidebar's icon at
 * the top left (private-repo/1p/plans/panels/ ruling 31), whichever side of the chat the tabs are on (the person
 * can put them on the left, `lib/panels-side.ts`; the toggle stays in the corner and its glyph follows): a round item on the floating row's
 * surface, at the same spot whether the tabs are out or collapsed. It hides the tabs on screen or brings collapsed ones back (their count on
 * it), or opens the Files tab, and shows only while a press can do one of those. It replaces the flap on the
 * divider, which sat over the chat and moved with the divider.
 */
export function PanelsToggle() {
  const toggle = usePanelsToggle();
  if (!toggle) return null;
  const { mode, count, attention, onToggle, side } = toggle;
  // The glyph is the panel's own side, so tabs on the left read as a left panel though the button stays in the corner.
  const Glyph = side === "left" ? PanelLeft : PanelRight;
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
        SIDE_TOGGLE_CLASS,
        mode === "hide" && "text-foreground",
        attention === "discover" && "panel-nudge-pulse ring-2 ring-[hsl(var(--brand-icon))]/40",
        attention === "activity" && "panel-activity-flash",
      )}
    >
      <Glyph className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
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
