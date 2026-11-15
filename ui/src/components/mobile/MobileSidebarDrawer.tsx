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

export interface MobileSidebarDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  triggerRef?: RefObject<HTMLButtonElement | null>;
}

/**
 * The main site sidebar, presented as a modal left drawer on phones. It opens
 * from the floating sidebar icon at the top left (SidebarToggle, which is the
 * `triggerRef` focus returns to), from the bottom bar's Menu slot in Admin,
 * or from a rightward swipe that starts in the inset edge region, which runs
 * from the top of the screen (there is no bar above it any more) down to the
 * bottom bar.
 */
export default function MobileSidebarDrawer({
  open,
  onOpenChange,
  triggerRef,
}: MobileSidebarDrawerProps) {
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
          className="pointer-events-none fixed z-20 w-6 select-none md:hidden"
          style={{
            top: "calc(var(--debug-panel-h, 0px) + env(safe-area-inset-top, 0px))",
            bottom: "calc(env(safe-area-inset-bottom, 0px) + 4rem)",
            left: "calc(env(safe-area-inset-left, 0px) + 1.5rem)",
          }}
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
          className="top-0 flex h-dvh w-[90vw] max-w-none flex-col gap-0 overflow-hidden overscroll-contain border-r-0 bg-sidebar p-0 text-sidebar-foreground shadow-[6px_0_18px_-10px_hsl(var(--gray-900)/0.18)] sm:max-w-none [&>button]:hidden"
          style={{
            ...closeSwipe.style,
            paddingTop: "env(safe-area-inset-top, 0px)",
            paddingBottom: "env(safe-area-inset-bottom, 0px)",
            paddingLeft: "env(safe-area-inset-left, 0px)",
          }}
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
          <div
            className="pointer-events-none absolute right-3 z-20"
            style={{ top: "calc(env(safe-area-inset-top, 0px) + 0.5rem)" }}
          >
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
