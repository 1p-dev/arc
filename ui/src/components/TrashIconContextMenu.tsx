import { useState, type ReactNode } from "react";
import { Trash2 } from "lucide-react";
import { cn } from "@/lib/utils";

import {
  Popover,
  PopoverAnchor,
  PopoverContent,
} from "@/components/ui/popover";

export function TrashIconContextMenu({
  children,
  collapsed = false,
  onEmpty,
  className,
}: {
  children: ReactNode;
  collapsed?: boolean;
  onEmpty: () => void;
  /** Classes on the wrapper, which is the flex item in its row (the sidebar stretches it to the account card's height). */
  className?: string;
}) {
  const [open, setOpen] = useState(false);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverAnchor asChild>
        <span
          className={cn("inline-flex", className)}
          onContextMenu={(event) => {
            event.preventDefault();
            setOpen(true);
          }}
          onKeyDown={(event) => {
            if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
            event.preventDefault();
            setOpen(true);
          }}
        >
          {children}
        </span>
      </PopoverAnchor>
      <PopoverContent
        role="menu"
        side={collapsed ? "right" : "top"}
        align="center"
        arrow
        className="w-48 overflow-visible p-1.5"
      >
        {/* The filter menu's row (private-repo/1p/plans/ui-shell/ B51): 32px at 13px with
            9px corners and a 10px gap, 44px on a phone for the thumb. */}
        <button
          type="button"
          role="menuitem"
          className="flex min-h-11 w-full cursor-pointer items-center gap-2.5 rounded-[9px] px-2 py-1.5 text-left text-sm tracking-normal text-destructive outline-none hover:bg-accent focus-visible:bg-accent focus-visible:ring-2 focus-visible:ring-ring md:min-h-8"
          onClick={() => {
            setOpen(false);
            onEmpty();
          }}
        >
          <Trash2 className="h-4 w-4 shrink-0" />
          Empty Trash now
        </button>
      </PopoverContent>
    </Popover>
  );
}
