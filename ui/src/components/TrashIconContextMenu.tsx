import { useState, type ReactNode } from "react";
import { Trash2 } from "lucide-react";

import {
  Popover,
  PopoverAnchor,
  PopoverContent,
} from "@/components/ui/popover";

export function TrashIconContextMenu({
  children,
  collapsed = false,
  onEmpty,
}: {
  children: ReactNode;
  collapsed?: boolean;
  onEmpty: () => void;
}) {
  const [open, setOpen] = useState(false);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverAnchor asChild>
        <span
          className="inline-flex"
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
        className="w-48 overflow-visible p-1"
      >
        <button
          type="button"
          role="menuitem"
          className="flex min-h-11 w-full cursor-pointer items-center rounded-lg px-2 py-1.5 text-left text-sm text-destructive outline-none hover:bg-accent focus-visible:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => {
            setOpen(false);
            onEmpty();
          }}
        >
          <Trash2 className="mr-2 h-4 w-4" />
          Empty Trash now
        </button>
      </PopoverContent>
    </Popover>
  );
}
