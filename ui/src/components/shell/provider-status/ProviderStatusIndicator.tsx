/**
 * The provider status control and its panel (private-repo/1p/plans/ui-shell/ B28: moved out of Layout.tsx;
 * redrawn 2026-11-14, Frank: "a proper redesign of this, as you did with the other one").
 *
 * The panel is a strip of tiles, one per account in the operator's own order (re-read each time the panel opens),
 * active accounts first (./tile-order.ts), plus Background services; under it the selected account's detail
 * (./AccountStatusDetail.tsx), then the freshness line with its refresh and "Manage accounts". Each tile names the
 * account and gives one state in words (./tile-state.ts): its most-used limit as a meter with its percentage,
 * "Paused" and when it is back, "Idle", "Signed out". Alerts (a problem, a cooldown, usage at 85% or more) with
 * per-account mutes, the cooldown clear with its toast and the service status link are unchanged. The panel is
 * z-[600] so it clears the site-assist panel (z-40) and dialogs (z-50): engram/concepts/projects/header-status-panel.md.
 *
 * The panel's width never depends on how many tiles there are: 44.5rem on a desktop, room for six whole tiles between
 * the scroll arrows beside the hidden tiles' menu, the screen less 8px a side on a phone. It grew with the tiles before, so with two accounts it
 * was two tiles wide and a cooldown's sentence stood in a tall column of single words. A strip with more tiles than
 * fit scrolls, with arrows and a menu of the hidden ones.
 *
 * Two triggers for one panel, both floating with the panel below them at the
 * corner's placement, its nub pointing at the trigger and all four corners
 * rounded (CORNER_POPUP_PLACEMENT, B45; data-shell-corner, index.css) while
 * the HEADER_POPOVER_MARKER backing stays for ClearType. `corner` is the h-8
 * opaque round trigger for the floating status corner (rulings 4, 9 and B22):
 * bg-card on the raised tier with the plug glyph, the form the corner shows on
 * a phone, where the pill is left out. `readout` is the corner's text segment
 * (B16, B31): the plug glyph, the account count and a muted "ok" inside the
 * corner's pill, or the red alert fill with its count (no ripple), with the
 * same panel below it. It renders nothing until the accounts have been read,
 * so the pill never shows a zero that is only a pending answer.
 *
 * The state is `useProviderStatus` and the panel `ProviderStatusPanel`, so the phone's bell sheet draws the same
 * panel from the same state (mobile shell section 04); the pure helpers (chips, ordering, tabs, alerts) live in
 * ./header-chips.ts.
 */
import { Plug } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { HEADER_POPOVER_MARKER } from "@/lib/header-popover";
import {
  CORNER_POPUP_PLACEMENT,
  CORNER_SEGMENT_CLASS,
  SEGMENT_ICON_CLASS,
  SEGMENT_ICON_STROKE,
  SegmentDim,
  ShellTouchReach,
} from "../corner-segments";
import { cn } from "@/lib/utils";
import { ProviderStatusDetails, ProviderStatusPanel } from "./ProviderStatusPanel";
import { useProviderStatus } from "./useProviderStatus";

/**
 * The panel's width, fixed (Frank, 2026-11-14: "with less providers in the top this shows a huge vertical column of
 * text where paused is"), never a function of the tiles. On a desktop 44.5rem: six whole 96px tiles between the scroll
 * arrows, which lie over the strip's ends, beside the hidden tiles' menu; two more than the 34rem it was (Frank,
 * 2026-11-25: "add another 2 slots to that max size it goes to, it's too few items"). On a phone the screen less the
 * corner's 8px collision padding a side, where it spans the screen as a sheet would.
 */
export const STATUS_PANEL_WIDTH_CLASS = "w-[min(44.5rem,calc(100vw-1rem))]";

export interface ProviderStatusIndicatorProps {
  /**
   * `corner` (default): the floating status corner's round trigger, with the
   * panel opening below it. `readout`: the corner's text segment inside its
   * pill, the same panel below.
   */
  variant?: "corner" | "readout";
}

export function ProviderStatusIndicator({ variant = "corner" }: ProviderStatusIndicatorProps) {
  const readout = variant === "readout";
  const status = useProviderStatus();
  const {
    open,
    handleOpenChange,
    accounts,
    chips,
    alertCount,
    hasProviderAlert,
    shouldAnimateProviderAlert,
    providerAttentionKey,
    triggerLabel,
    triggerTitle,
  } = status;

  // The readout shows the account count, so it waits for the accounts.
  if (readout && accounts === null) return null;

  return (
    <>
      <Popover open={open} onOpenChange={handleOpenChange}>
        <PopoverTrigger asChild>
          {readout ? (
            // The corner's segment (the mock's .seg with the plug glyph): a
            // direct child of the pill, which supplies its edges. An alert
            // fills it red with the alert count where the ok state shows the
            // account count. The fill is the whole of the alert: no ripple,
            // whose ring stood 2px outside a middle segment as a square above
            // and below the round pill (the check:corner finding).
            <button
              type="button"
              data-shell-corner-readout="providers"
              className={cn(
                CORNER_SEGMENT_CLASS,
                "relative select-none",
                hasProviderAlert &&
                  "bg-destructive text-destructive-foreground hover:bg-destructive/90 data-[state=open]:bg-destructive/90",
              )}
              aria-label={triggerLabel}
              title={triggerTitle}
            >
              <span
                key={`shake-${providerAttentionKey}`}
                className={`inline-flex ${
                  hasProviderAlert && shouldAnimateProviderAlert ? "alert-bell-icon-flash" : ""
                }`}
              >
                <Plug className={SEGMENT_ICON_CLASS} strokeWidth={SEGMENT_ICON_STROKE} aria-hidden="true" />
              </span>
              {hasProviderAlert ? (
                <>
                  {alertCount}
                  <SegmentDim className="text-destructive-foreground">{alertCount === 1 ? "alert" : "alerts"}</SegmentDim>
                </>
              ) : (
                <>
                  {chips.length}
                  <SegmentDim>ok</SegmentDim>
                </>
              )}
            </button>
          ) : (
          <button
            type="button"
            className={cn(
              "group relative flex items-center justify-center transition-all",
              // The floating row's surface (.shell-float, B34) as a 32px circle.
              "shell-float w-8",
              hasProviderAlert
                ? "border border-destructive bg-destructive text-destructive-foreground shadow-sm hover:bg-destructive/90"
                // Open, it takes the pressed tone the mock gives its round buttons.
                : "text-foreground hover:bg-accent data-[state=open]:bg-accent",
            )}
            aria-label={triggerLabel}
            title={triggerTitle}
          >
            {/* The shake animates a wrapper span, not the svg: Chrome cannot
                run transform animations on SVG elements on the compositor, so
                animating the icon directly ticked style + commit on the main
                thread for as long as the alert stayed unacknowledged. */}
            <span
              key={`shake-${providerAttentionKey}`}
              className={`inline-flex ${
                hasProviderAlert && shouldAnimateProviderAlert ? "alert-bell-icon-flash" : ""
              }`}
            >
              {/* The plug, as the segment and the corner's menu show it. */}
              <Plug
                className={cn(
                  SEGMENT_ICON_CLASS,
                  hasProviderAlert && "text-destructive-foreground",
                )}
                strokeWidth={SEGMENT_ICON_STROKE}
                aria-hidden="true"
              />
            </span>
            {hasProviderAlert && shouldAnimateProviderAlert ? (
              <span key={`ripple-${providerAttentionKey}`} aria-hidden="true" data-alert-ripple className="alert-bell-ripple" />
            ) : null}
            {/* On a phone, where this round form stands in for the segment,
                a finger gets about 44px (dev-skills/ui-responsive). */}
            <ShellTouchReach />
          </button>
          )}
        </PopoverTrigger>
        {/* The corner's placement and nub (B45). The content stays unclipped
            so the nub, which Radix draws just outside it, shows; the tabs
            clip instead, at the panel's own rounding. */}
        <PopoverContent
          {...CORNER_POPUP_PLACEMENT}
          {...HEADER_POPOVER_MARKER}
          data-shell-corner=""
          data-provider-status-panel=""
          className={cn("z-[600] flex max-h-[calc(100dvh-5rem)] max-w-none flex-col p-0", STATUS_PANEL_WIDTH_CLASS)}
        >
          {/* Closed as it always was from inside the panel: the tile order stays held until the popover closes itself. */}
          <ProviderStatusPanel status={status} onDismiss={() => status.setOpen(false)} />
        </PopoverContent>
      </Popover>
      <ProviderStatusDetails status={status} />
    </>
  );
}
