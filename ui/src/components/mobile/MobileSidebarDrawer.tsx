import type { RefObject } from "react";
import { X } from "lucide-react";

import Sidebar from "@/components/Sidebar";
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetTitle,
} from "@/components/ui/sheet";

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
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        id="mobile-navigation-drawer"
        side="left"
        data-mobile-navigation-drawer
        className="flex h-dvh w-[90vw] max-w-none flex-col gap-0 overflow-hidden overscroll-contain bg-sidebar p-0 text-sidebar-foreground sm:max-w-none [&>button]:hidden"
        style={{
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
          style={{ top: "calc(env(safe-area-inset-top, 0px) + 0.5rem)" }}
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
          <Sidebar presentation="drawer" onNavigate={() => onOpenChange(false)} />
        </div>
      </SheetContent>
    </Sheet>
  );
}
