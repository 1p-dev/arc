import { useCallback, useEffect, useId, useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";
import { X } from "lucide-react";
import { useLocation } from "react-router-dom";
import { isToastPress } from "@/components/ui/sonner";
import { usePresentation } from "@/contexts/PresentationContext";
import { cn } from "@/lib/utils";

/**
 * A panel that stands in the frame's list place beside the app rail (Projects, and in step 3 Settings and his own
 * panel). Step 3 passes only a panel's heading/content and `onClose`; the holder handles covering vs floating,
 * outside-press dismissal, Escape, route changes and focus return.
 */
export interface SidebarPanel {
  /** Stable identifier for the active panel ("projects", "settings", "account"). */
  id: string;
  /** Accessible name, also drawn as the default heading when `header` is omitted. */
  title: string;
  /** Optional custom heading content placed beside the close button (e.g. his picture, name and line). */
  header?: ReactNode;
  /** The panel's body, rendered inside the holder on `bg-sidebar`. */
  content: ReactNode;
  /** Closes the panel (called on close button, outside press, Escape, or route change). `returnFocus` is true on close button or Escape. */
  onClose: (returnFocus?: boolean) => void;
  /**
   * The rail button that opened this panel: excluded from outside-press dismissal (so a second press toggles cleanly)
   * and receives focus when the panel closes by Escape, close button, or same-page pick.
   */
  triggerRef?: RefObject<HTMLElement | null>;
}

export interface SidebarPanelHolderProps {
  panel: SidebarPanel;
  /** Left edge of the panel (the app rail's width, or 0 for Compact Sidebar). */
  railWidth: number;
  /** Width of the panel (the list's width, never the wider Inbox list's). */
  width: number;
  /** `"cover"` while covering a visible list, `"float"` over a hidden list or a page with no list. */
  mode: "cover" | "float";
  /** True when floating over a page or over a wider page list (e.g. Inbox) so the right edge wears a shadow. */
  elevated: boolean;
}

const HIGHER_LAYER_SELECTOR =
  '[data-radix-popper-content-wrapper], [role="menu"], [role="alertdialog"], [role="dialog"]:not([data-sidebar-panel])';

/**
 * One holder in the page frame for panels standing in the list's place. It sits beside the rail above the list's aside
 * (so the list stays mounted and never reloads, and a press inside the panel never triggers the aside's click-to-pin
 * handlers), wears opaque `bg-sidebar` from head to foot for sharp text on Windows, and closes on the close button,
 * outside press, Escape, or any change of page.
 */
export function SidebarPanelHolder({ panel, railWidth, width, mode, elevated }: SidebarPanelHolderProps) {
  const { pathname } = useLocation();
  const desktopWindow = Boolean(usePresentation().desktop);
  const headingId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(panel.onClose);
  const triggerRefRef = useRef(panel.triggerRef);
  useLayoutEffect(() => {
    onCloseRef.current = panel.onClose;
    triggerRefRef.current = panel.triggerRef;
  });

  const closeAndReturnFocus = useCallback(() => {
    onCloseRef.current(true);
    const trigger = triggerRefRef.current?.current;
    if (trigger && document.activeElement !== trigger && !trigger.closest("[inert]")) {
      trigger.focus({ preventScroll: true });
    }
  }, []);

  // Move focus into the panel when it opens or swaps to another panel, unless the panel's own content already took it
  // (e.g. Projects focusing its search box or list).
  useEffect(() => {
    const el = panelRef.current;
    if (!el || el.contains(document.activeElement)) return;
    (el.querySelector<HTMLElement>("[data-sidebar-panel-autofocus]") ?? el).focus({ preventScroll: true });
  }, [panel.id]);

  // Close on any change of page.
  const openedPathRef = useRef(pathname);
  useEffect(() => {
    if (openedPathRef.current === pathname) return;
    openedPathRef.current = pathname;
    onCloseRef.current();
  }, [pathname]);

  // Close on Escape, a press outside the panel, or focus moving into an iframe outside the panel (apps / previews
  // swallow pointer events so no pointerdown reaches this document; leaving the browser window alone leaves focus
  // off any iframe and keeps the panel open).
  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (panelRef.current?.contains(target)) return;
      if (triggerRefRef.current?.current?.contains(target)) return;
      if (target instanceof Element && target.closest("[data-sidebar-panel-trigger]")) return;
      if (target instanceof Element && (target.closest(HIGHER_LAYER_SELECTOR) || isToastPress(target))) return;
      onCloseRef.current();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (document.querySelector(HIGHER_LAYER_SELECTOR)) return;
      event.preventDefault();
      event.stopPropagation();
      closeAndReturnFocus();
    };
    let blurTimer: number | null = null;
    const clearBlurTimer = () => {
      if (blurTimer !== null) {
        window.clearTimeout(blurTimer);
        blurTimer = null;
      }
    };
    const onWindowBlur = () => {
      clearBlurTimer();
      // Firefox moves document.activeElement to an iframe on the tick after window blur.
      blurTimer = window.setTimeout(() => {
        blurTimer = null;
        const active = document.activeElement;
        if (
          active instanceof Element &&
          active.tagName === "IFRAME" &&
          !panelRef.current?.contains(active) &&
          !active.closest(HIGHER_LAYER_SELECTOR)
        ) {
          onCloseRef.current();
        }
      }, 0);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      clearBlurTimer();
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", onWindowBlur);
    };
  }, [closeAndReturnFocus]);

  return (
    <div
      ref={panelRef}
      role="dialog"
      aria-labelledby={panel.header ? undefined : headingId}
      aria-label={panel.header ? panel.title : undefined}
      tabIndex={-1}
      data-sidebar-panel={panel.id}
      data-sidebar-panel-mode={mode}
      className={cn(
        "absolute bottom-0 top-0 z-[42] hidden flex-col bg-sidebar text-sidebar-foreground outline-none md:flex",
        elevated ? "shadow-floating" : "border-r border-sidebar-border",
      )}
      style={{ left: railWidth, width }}
    >
      <div
        data-sidebar-panel-head=""
        data-sidekick-drag={desktopWindow ? "" : undefined}
        className={cn(
          "flex shrink-0 items-center justify-between gap-2 bg-sidebar pb-2 pr-4 pt-4",
          panel.header ? "pl-4" : "pl-6",
        )}
      >
        {panel.header ?? (
          <h2 id={headingId} className="min-w-0 truncate text-[15px] font-semibold tracking-[-0.01em] text-sidebar-foreground">
            {panel.title}
          </h2>
        )}
        <button
          type="button"
          data-sidebar-panel-close=""
          data-sidekick-no-drag={desktopWindow ? "" : undefined}
          onClick={closeAndReturnFocus}
          aria-label="Close"
          className="flex h-[30px] w-[30px] shrink-0 cursor-pointer items-center justify-center rounded-[8px] bg-sidebar-accent text-muted-foreground transition-colors hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring"
        >
          <X className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
        </button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col bg-sidebar">{panel.content}</div>
    </div>
  );
}
