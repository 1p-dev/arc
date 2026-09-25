import { useCallback, useRef, type RefObject } from "react";
import { X } from "lucide-react";

import { useLocation } from "react-router-dom";
import Sidebar from "@/components/sidebar/Sidebar";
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

/** The main site sidebar, presented as a modal left drawer on phones. */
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
      {!open ? (
        <div
          ref={edgeSwipeRegionRef}
          aria-hidden="true"
          data-mobile-navigation-swipe-edge
          className="pointer-events-none fixed z-20 w-6 select-none md:hidden"
          style={{
            top: "calc(var(--debug-panel-h, 0px) + env(safe-area-inset-top, 0px) + var(--topbar-height))",
            bottom: "calc(env(safe-area-inset-bottom, 0px) + 4rem)",
            left: "calc(env(safe-area-inset-left, 0px) + 1.5rem)",
          }}
        />
      ) : null}

      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetContent
          {...closeSwipe}
          id="mobile-navigation-drawer"
          side="left"
          data-mobile-navigation-drawer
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

          <div
            className="pointer-events-none absolute right-2 z-20"
            style={{ top: "calc(env(safe-area-inset-top, 0px) + 0.25rem)" }}
          >
            <SheetClose asChild>
              <button
                type="button"
                className="pointer-events-auto flex h-11 w-11 items-center justify-center rounded-lg bg-white text-slate-600 shadow-sm ring-1 ring-black/10 transition-colors hover:bg-slate-50 hover:text-slate-950 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-sidebar"
                aria-label="Close navigation menu"
              >
                <X className="h-5 w-5" aria-hidden="true" />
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
