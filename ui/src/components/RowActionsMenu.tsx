import { Fragment, type ComponentType, type ReactNode } from "react";
import { MoreVertical } from "lucide-react";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";

// ---------------------------------------------------------------------------
// Centralised row actions: define a row's actions ONCE as a RowAction[] and
// render them both as the ⋮ dropdown (RowActionsDropdown) and as a right-click
// context menu wrapping the row (RowActionsContextMenu). Any list row in the
// app should use this pair instead of hand-rolling menus.
// ---------------------------------------------------------------------------

export type RowAction = {
  key: string;
  label: string;
  icon?: ComponentType<{ className?: string }>;
  onSelect: () => void;
  disabled?: boolean;
  /** Render in the destructive colour (delete-style actions). */
  destructive?: boolean;
  /** Draw a separator above this item. */
  separatorBefore?: boolean;
};

function itemClassName(action: RowAction): string | undefined {
  return action.destructive ? "text-destructive focus:text-destructive" : undefined;
}

/** Right-click menu for a list row. Wrap the row element; `asChild` keeps the DOM shape. */
export function RowActionsContextMenu({
  items,
  children,
  onOpenChange,
}: {
  items: RowAction[];
  children: ReactNode;
  onOpenChange?: (open: boolean) => void;
}) {
  if (items.length === 0) return <>{children}</>;
  return (
    <ContextMenu onOpenChange={onOpenChange}>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent className="w-44">
        {items.map((action) => {
          const Icon = action.icon;
          return (
            <Fragment key={action.key}>
              {action.separatorBefore && <ContextMenuSeparator />}
              <ContextMenuItem
                disabled={action.disabled}
                className={itemClassName(action)}
                onClick={(e) => { e.stopPropagation(); action.onSelect(); }}
              >
                {Icon && <Icon className="h-3.5 w-3.5 mr-2" />}
                {action.label}
              </ContextMenuItem>
            </Fragment>
          );
        })}
      </ContextMenuContent>
    </ContextMenu>
  );
}

/** The ⋮ trigger + dropdown for the same actions. */
export function RowActionsDropdown({
  items,
  open,
  onOpenChange,
  align = "end",
  triggerClassName,
  ariaLabel = "Row actions",
}: {
  items: RowAction[];
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  align?: "start" | "center" | "end";
  triggerClassName?: string;
  ariaLabel?: string;
}) {
  if (items.length === 0) return null;
  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={ariaLabel}
          className={cn(
            "p-1 rounded-full cursor-pointer transition-colors text-muted-foreground hover:text-foreground hover:bg-accent-foreground/10",
            triggerClassName,
          )}
          onClick={(e) => e.stopPropagation()}
        >
          <MoreVertical className="h-4 w-4" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align={align} className="w-44">
        {items.map((action) => {
          const Icon = action.icon;
          return (
            <Fragment key={action.key}>
              {action.separatorBefore && <DropdownMenuSeparator />}
              <DropdownMenuItem
                disabled={action.disabled}
                className={itemClassName(action)}
                onClick={(e) => { e.stopPropagation(); action.onSelect(); }}
              >
                {Icon && <Icon className="h-3.5 w-3.5 mr-2" />}
                {action.label}
              </DropdownMenuItem>
            </Fragment>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
