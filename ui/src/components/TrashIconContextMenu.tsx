import type { ReactNode } from "react";
import * as ContextMenuPrimitive from "@radix-ui/react-context-menu";
import { Trash2 } from "lucide-react";

import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";

export function TrashIconContextMenu({
  children,
  onEmpty,
}: {
  children: ReactNode;
  onEmpty: () => void;
}) {
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent className="w-48 overflow-visible">
        <ContextMenuItem
          className="min-h-11 cursor-pointer text-destructive focus:text-destructive"
          onSelect={onEmpty}
        >
          <Trash2 className="mr-2 h-4 w-4" />
          Empty Trash now
        </ContextMenuItem>
        <ContextMenuPrimitive.Arrow asChild width={20} height={10}>
          <svg viewBox="0 -2 20 12" className="relative z-10 block !-my-px">
            <polygon points="0,-2 10,10 20,-2" fill="hsl(var(--popover))" />
            <polyline
              points="0,0 10,10 20,0"
              fill="none"
              stroke="hsl(var(--border))"
              strokeWidth="1"
              strokeLinejoin="round"
            />
          </svg>
        </ContextMenuPrimitive.Arrow>
      </ContextMenuContent>
    </ContextMenu>
  );
}
