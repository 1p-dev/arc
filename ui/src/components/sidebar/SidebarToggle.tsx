import { forwardRef } from "react";
import { PanelLeft } from "lucide-react";
import { ShellTouchReach } from "@/components/shell/corner-segments";
import { usePresentation } from "@/contexts/PresentationContext";
import { useSidebarCollapse } from "@/contexts/SidebarCollapseContext";
import { cn } from "@/lib/utils";

/** The phone drawer the toggle opens there (MobileSidebarDrawer's id). */
export const MOBILE_NAVIGATION_DRAWER_ID = "mobile-navigation-drawer";

// Desktop: the demo's plain .peek-btn (private-repo/1p/plans/ui-shell/ B32, B42), 30px with
// 8px corners (--radius-md) under the hover tone, 9px from the top as the
// demo has it (the holder is 10px down for the 32px pills, hence -1px), so its
// centre is the 48px title row's and it lines up with the name and the search
// icon; phone: the floating pill, on the floating row's 10px line.
const TOGGLE_CLASS =
  "shell-backed flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full [corner-shape:round] bg-card text-muted-foreground shadow-raised transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:-mt-px md:h-[30px] md:w-[30px] md:rounded-[var(--radius-md)] md:[corner-shape:squircle] md:bg-transparent md:shadow-none md:hover:bg-sidebar-accent md:before:hidden";

// While tabs hold the sidebar's room the chat is a narrow column whose controls float on the floating row's surface,
// so the icon wears it too, as a round item beside the chat's centred pill (private-repo/1p/plans/panels/ ruling 24, operator
// 2026-10-13: "in a panel ... same style as the centered info panel", only in that mode).
const FLOATING_TOGGLE_CLASS =
  "shell-float flex w-8 shrink-0 cursor-pointer items-center justify-center text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

export interface SidebarToggleProps {
  className?: string;
  /**
   * A phone (private-repo/1p/plans/ui-shell/, B1 as overturned, B13): the sidebar is the
   * drawer there, so the same icon opens it instead of hiding or pinning the
   * column. `open` is the drawer's state; `onOpen` opens it.
   */
  drawer?: { open: boolean; onOpen: () => void };
  /** The page has no list beside the app rail: the icon keeps its place, dimmed, and does nothing. */
  idle?: boolean;
  /** It stands on the app rail and not over the page, so it keeps its plain look while tabs hold the list's room. */
  onRail?: boolean;
}

/**
 * The one sidebar icon (private-repo/1p/plans/ui-shell/ rulings 14, 15 and 19, B10, B34):
 * it sits at the top left of the shell row in every state and never moves.
 * Pinned, it hides the sidebar; hidden, resting on it peeks the sidebar
 * (useSidebarPeek watches this element) and pressing it pins. While a wide
 * preview has the sidebar's room (`overrideHidden`, B10) it is the one way
 * back: there a press only floats the sidebar (a peek), never closes or pins it; while a preview is on and the
 * sidebar is pinned, it hides through `requestHide`, the preview's own hide,
 * never the persisted choice. A sidebar the operator hid stays theirs to pin.
 *
 * On a phone it is the drawer's trigger with the contract the bar's Menu
 * button had: a dialog opener (`aria-haspopup`, `aria-expanded`,
 * `aria-controls`) the drawer returns focus to on close, with the finger's
 * reach of about 44px around its 32px circle.
 *
 * On a phone it wears the floating row's surface (B34): h-8, round, opaque
 * card tone on the raised tier with the inset square backing so its glyph sits
 * on opaque paint (ruling 4), the same as the chat's own controls and the
 * corner, since it floats over content there. On the desktop it is the
 * demo's plain 30px icon (B42) on the sidebar's own paint, with the 8px hover
 * shape of the mock's .peek-btn.
 */
export const SidebarToggle = forwardRef<HTMLButtonElement, SidebarToggleProps>(
  function SidebarToggle({ className, drawer, idle = false, onRail = false }, ref) {
    const { hidden, setHidden, overrideHidden, previewActive, requestHide, peeking, setPeeking } = useSidebarCollapse();
    const desktopWindow = Boolean(usePresentation().desktop);
    if (drawer) {
      return (
        <button
          ref={ref}
          type="button"
          data-sidebar-toggle
          onClick={drawer.onOpen}
          aria-label="Menu"
          title="Menu"
          aria-haspopup="dialog"
          aria-expanded={drawer.open}
          aria-controls={MOBILE_NAVIGATION_DRAWER_ID}
          className={cn(TOGGLE_CLASS, className)}
        >
          <PanelLeft className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
          <ShellTouchReach />
        </button>
      );
    }
    const shown = !hidden && !overrideHidden && !idle;
    // Beside tabs the float is the sidebar on screen, so the icon says whether it is out (the 2026-10-13 audit).
    const out = overrideHidden && !idle ? peeking : shown;
    const label = out ? "Hide sidebar" : "Show sidebar";
    return (
      <button
        ref={ref}
        type="button"
        data-sidebar-toggle
        data-sidekick-no-drag={desktopWindow ? "" : undefined}
        disabled={idle}
        onClick={(event) => {
          // During a preview the icon drives the preview's own hide (B10), as
          // the avatar did before the bar went: hiding flattens the composer
          // and the thread and the sidebar comes back when the preview ends,
          // and the operator's persisted choice is never written.
          // While tabs hold the sidebar's room it only floats (private-repo/1p/plans/panels/, operator 2026-10-13): resting on the
          // icon has floated it already, so a click is ignored, and only opens it when nothing did (a keyboard press).
          // Toggling it closed under the pointer made it flick shut and float back.
          // A keyboard press (a click with no pointer, detail 0) toggles it, so the keyboard can put it away again.
          if (overrideHidden) { if (!peeking) setPeeking(true); else if (event.detail === 0) setPeeking(false); }
          else if (previewActive && !hidden) requestHide();
          // Pinning ends a peek in the same commit (SidebarCollapseContext).
          else setHidden((current) => !current);
        }}
        aria-label={label}
        title={label}
        aria-expanded={out}
        className={cn(
          overrideHidden && !onRail ? FLOATING_TOGGLE_CLASS : TOGGLE_CLASS,
          onRail && "md:mt-px",
          idle && "pointer-events-none opacity-40",
          className,
        )}
      >
        <PanelLeft className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
        {/* A tablet wide enough for the column gets the same reach. */}
        <ShellTouchReach />
      </button>
    );
  },
);

export default SidebarToggle;
