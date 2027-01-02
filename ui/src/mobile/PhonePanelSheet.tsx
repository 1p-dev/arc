import { useCallback, useId, useRef, useState, type RefObject } from "react";
import { X } from "lucide-react";
import { ShellTouchReach } from "@/components/shell/corner-segments";
import type { SidebarPanel } from "@/components/sidebar/SidebarPanelHolder";
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetTitle,
} from "@/components/ui/sheet";
import { useHorizontalSwipeGesture } from "@/hooks/useHorizontalSwipeGesture";
import { cn } from "@/lib/utils";

/**
 * Stop Escape on the nested sheet so nothing underneath (the Menu sheet) closes on the same keypress.
 */
const keepEscapeHere = (event: KeyboardEvent) => event.stopPropagation();

export interface PhonePanelSheetProps {
  /** The open phone panel (Settings or his own panel), or null while closed. */
  panel: SidebarPanel | null;
  /** True while closing because a link inside the sheet navigated away (skips returning focus into the closing Menu). */
  closingForNavigation?: boolean;
}

/**
 * Full-height sheet opened over the phone's Menu for Settings and his own panel (ribbon and Compact Sidebar alike).
 * Shares the panels' content with the desktop `SidebarPanelHolder`, fills the screen width with no cap, wears opaque
 * `bg-sidebar` with no rounded-corner clip so Windows text stays sharp, clears the clock (`pt-safe-top`) and landscape
 * notch (`pl-safe-left`) while `SheetContent` clears the home indicator (`h-safe-bottom`), and closes only itself on
 * Escape, left swipe, close button or the phone's Back, returning focus to the icon that opened it.
 */
export function PhonePanelSheet({ panel, closingForNavigation = false }: PhonePanelSheetProps) {
  const headingId = useId();
  const open = panel !== null;
  // Keep the last open panel while Radix runs its close lifecycle so `onCloseAutoFocus` fires before portal unmount.
  const [shown, setShown] = useState<SidebarPanel | null>(panel);
  if (panel && panel !== shown) setShown(panel);
  const active = panel ?? shown;
  const onCloseRef = useRef(panel?.onClose);
  const lastTriggerRef = useRef<RefObject<HTMLElement | null> | undefined>(undefined);
  const closingForNavRef = useRef(closingForNavigation);
  onCloseRef.current = panel?.onClose;
  if (panel?.triggerRef) lastTriggerRef.current = panel.triggerRef;
  closingForNavRef.current = closingForNavigation;

  const close = useCallback(() => {
    onCloseRef.current?.();
  }, []);
  const closeSwipe = useHorizontalSwipeGesture("left", close);

  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        if (!next) close();
      }}
    >
      {active ? (
        <SheetContent
          {...closeSwipe}
          side="left"
          showCloseButton={false}
          data-phone-panel-sheet={active.id}
          data-sidebar-panel={active.id}
          data-presentation="phone"
          aria-labelledby={active.header ? undefined : headingId}
          aria-label={active.header ? active.title : undefined}
          overlayClassName="cursor-pointer bg-black/40 dark:bg-black/60"
          className="flex h-full w-full max-w-none flex-col gap-0 overflow-hidden overscroll-contain border-r-0 bg-sidebar p-0 pl-safe-left pt-safe-top text-sidebar-foreground shadow-floating sm:max-w-none [&>button]:hidden"
          style={{ ...closeSwipe.style, top: 0 }}
          onEscapeKeyDown={keepEscapeHere}
          onCloseAutoFocus={(event) => {
            const trigger = lastTriggerRef.current?.current;
            if (closingForNavRef.current || !trigger || !trigger.isConnected) return;
            event.preventDefault();
            trigger.focus({ preventScroll: true });
          }}
        >
          <SheetTitle className="sr-only">{active.title}</SheetTitle>
          <SheetDescription className="sr-only">
            {active.id === "settings"
              ? "Activity, agents and data, and Admin pages."
              : "Your contact card, personal Admin pages, theme, help and Log out."}
          </SheetDescription>
          <div
            data-sidebar-panel-head=""
            className={cn(
              "flex shrink-0 items-center justify-between gap-2 bg-sidebar pb-2 pr-4 pt-4",
              active.header ? "pl-4" : "pl-6",
            )}
          >
            {active.header ?? (
              <h2
                id={headingId}
                className="min-w-0 truncate text-[15px] font-semibold tracking-[-0.01em] text-sidebar-foreground"
              >
                {active.title}
              </h2>
            )}
            <SheetClose asChild>
              <button
                type="button"
                data-sidebar-panel-close=""
                aria-label="Close"
                className="relative flex h-[30px] w-[30px] shrink-0 cursor-pointer items-center justify-center rounded-[8px] bg-sidebar-accent text-muted-foreground transition-colors hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring"
              >
                <X className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
                <ShellTouchReach />
              </button>
            </SheetClose>
          </div>
          <div className="flex min-h-0 flex-1 flex-col bg-sidebar">{active.content}</div>
        </SheetContent>
      ) : null}
    </Sheet>
  );
}
