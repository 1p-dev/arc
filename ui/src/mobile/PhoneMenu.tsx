import { useCallback, useRef, type RefObject } from "react";
import { X } from "lucide-react";

import { useLocation } from "react-router-dom";
import { ShellTouchReach } from "@/components/shell/corner-segments";
import Sidebar from "@/components/sidebar/Sidebar";
import { MOBILE_NAVIGATION_DRAWER_ID } from "@/components/sidebar/SidebarToggle";
import AdminSidebar from "@/components/sidebar/AdminSidebar";
import { isAdminPath } from "@/lib/admin-routes";
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetTitle,
} from "@/components/ui/sheet";
import {
  useDocumentHorizontalSwipeGesture,
  useHorizontalSwipeGesture,
} from "@/hooks/useHorizontalSwipeGesture";

/**
 * Escape in the sidebar's chat search clears the search first (SidebarChatSearchField), and Escape in the open agent
 * picker closes the picker first (SidebarRecentChats), instead of taking the whole Menu with it. The Menu's dialog
 * hears Escape on the document before either control does, so it lets those by.
 */
function keepEscapeInMenu(event: KeyboardEvent): void {
  if (document.querySelector("[data-phone-panel-sheet]")) {
    event.preventDefault();
    return;
  }
  const target = event.target;
  if (target instanceof HTMLInputElement && target.value !== "" && target.closest("[data-sidebar-chat-search]")) {
    event.preventDefault();
    return;
  }
  if (
    (target instanceof Element && target.closest("[data-sidebar-agent-picker], [data-drawer-projects-panel]")) ||
    document.querySelector(
      '[role="dialog"][data-state="open"]:not([data-mobile-navigation-drawer]), [role="alertdialog"][data-state="open"]',
    )
  ) {
    event.preventDefault();
  }
}

function keepOutsideWhileNestedSheetOpen(event: Event): void {
  if (document.querySelector("[data-phone-panel-sheet]")) event.preventDefault();
}

export interface PhoneMenuProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  triggerRef?: RefObject<HTMLButtonElement | null>;
}

/**
 * The Menu: the main site sidebar, presented as a modal left drawer on phones.
 * It opens from the sidebar icon at the top left of the frame's top row
 * (SidebarToggle, which is the `triggerRef` focus returns to), from the bottom
 * bar's Menu slot in Admin, or from a rightward swipe that starts in the inset
 * edge region. The region is laid out in the phone's frame, against the box of
 * the top row and the page (PhoneFrame), so it runs from under the status bar
 * down to the bottom bar with no offsets of its own; the sheet opens over the
 * whole screen and keeps the phone's room itself.
 */
export default function PhoneMenu({
  open,
  onOpenChange,
  triggerRef,
}: PhoneMenuProps) {
  const location = useLocation();
  const isAdminSurface = isAdminPath(location.pathname);
  const edgeSwipeRegionRef = useRef<HTMLDivElement>(null);
  const openDrawer = useCallback(() => onOpenChange(true), [onOpenChange]);
  const closeDrawer = useCallback(() => onOpenChange(false), [onOpenChange]);
  const closeSwipe = useHorizontalSwipeGesture("left", closeDrawer);
  useDocumentHorizontalSwipeGesture({
    direction: "right",
    enabled: !open,
    regionRef: edgeSwipeRegionRef,
    onSwipe: openDrawer,
  });

  return (
    <>
      {/* Geometry only: it takes no hits, so a tap or a vertical scroll that
          starts in it reaches the page under it. The swipe is read from touch
          events on the document (useDocumentHorizontalSwipeGesture), which
          keep coming while the browser pans; pointer events end in
          pointercancel there, and a touch-action on a region that takes hits
          would block the taps and the thread's scroll under it. */}
      {!open ? (
        <div
          ref={edgeSwipeRegionRef}
          aria-hidden="true"
          data-mobile-navigation-swipe-edge
          className="pointer-events-none absolute inset-y-0 left-6 z-20 w-6 select-none md:hidden"
        />
      ) : null}

      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetContent
          {...closeSwipe}
          id={MOBILE_NAVIGATION_DRAWER_ID}
          side="left"
          data-mobile-navigation-drawer
          // On an Admin route the sheet wears the Admin menu's ground too, so
          // the safe-area strips above and below the menu match it.
          data-nav-variant={isAdminSurface ? "admin" : undefined}
          overlayClassName="cursor-pointer bg-transparent"
          // The phone's room: the clock's above the title row and a sideways
          // phone's at the left; the sheet keeps the home indicator's under
          // the foot itself (ui/sheet.tsx).
          className="flex h-full w-[90vw] max-w-none flex-col gap-0 overflow-hidden overscroll-contain border-r-0 bg-sidebar p-0 pl-safe-left pt-safe-top text-sidebar-foreground shadow-[6px_0_18px_-10px_hsl(var(--gray-900)/0.18)] sm:max-w-none [&>button]:hidden"
          // From the frame's top, as tall as the frame (the layer is the frame's box on a phone, so it follows the
          // frame's measured height, which 100dvh does not in an iPhone app added under the old status-bar style).
          // The top is set here, not as top-0: tailwind-merge does not know the safe-* spacing keys, so a top-0 would
          // not replace the side sheet's top-safe-top, and the Menu would start a clock's room down.
          style={{ ...closeSwipe.style, top: 0 }}
          onEscapeKeyDown={keepEscapeInMenu}
          onPointerDownOutside={keepOutsideWhileNestedSheetOpen}
          onInteractOutside={keepOutsideWhileNestedSheetOpen}
          onCloseAutoFocus={(event) => {
            if (!triggerRef?.current) return;
            event.preventDefault();
            triggerRef.current.focus();
          }}
        >
          <SheetTitle className="sr-only">Navigation menu</SheetTitle>
          <SheetDescription className="sr-only">
            Browse the main navigation, recent chats, settings and account actions.
          </SheetDescription>

          {/* The sidebar toggle's phone pill (SidebarToggle, B34): a 32px
              round on the card tone and the raised tier, centred on the
              48px title row, with the finger's reach of about 44px around it. */}
          <div className="pointer-events-none absolute right-3 top-[calc(var(--safe-top)+0.5rem)] z-20">
            <SheetClose asChild>
              <button
                type="button"
                className="shell-backed pointer-events-auto flex h-8 w-8 items-center justify-center rounded-full [corner-shape:round] bg-card text-muted-foreground shadow-raised transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-sidebar"
                aria-label="Close navigation menu"
              >
                <X className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
                <ShellTouchReach />
              </button>
            </SheetClose>
          </div>

          <div className="min-h-0 flex-1">
            {isAdminSurface
              ? <AdminSidebar presentation="drawer" onNavigate={() => onOpenChange(false)} />
              : <Sidebar presentation="drawer" onNavigate={() => onOpenChange(false)} />}
          </div>
        </SheetContent>
      </Sheet>
    </>
  );
}
