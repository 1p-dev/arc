import { Fragment, useCallback, useRef, type ComponentType, type ReactElement, type ReactNode } from "react";
import { MoreVertical } from "lucide-react";
import {
  ContextMenu,
  ContextMenuCheckboxItem,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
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
  /** When set, render as a checkbox item showing this on/off state (toggle-style actions). */
  checked?: boolean;
  /** Muted text after the label — e.g. why a disabled item can't be used. */
  hint?: string;
};

function itemClassName(action: RowAction): string | undefined {
  return action.destructive ? "text-destructive focus:text-destructive" : undefined;
}

function itemBody(action: RowAction): ReactNode {
  const Icon = action.icon;
  return (
    <>
      {Icon && <Icon className="h-3.5 w-3.5 mr-2" />}
      {action.label}
      {action.hint && <span className="ml-auto pl-3 text-xs text-muted-foreground">{action.hint}</span>}
    </>
  );
}

/** Right-click menu for a list row. Wrap the row element; `asChild` keeps the DOM shape. */
export function RowActionsContextMenu({
  items,
  children,
  onOpenChange,
  arrow = false,
}: {
  items: RowAction[];
  children: ReactNode;
  onOpenChange?: (open: boolean) => void;
  /** Draw the usual pointer nub at the context-menu origin. */
  arrow?: boolean;
}) {
  const openRef = useRef(false);
  const handleOpenChange = useCallback((open: boolean) => {
    // Radix can report a cancelled touch gesture as `false` even though the
    // context menu never opened. Forward only real transitions so row-level
    // post-close guards do not swallow the tap that follows that cancellation.
    if (open === openRef.current) return;
    openRef.current = open;
    onOpenChange?.(open);
  }, [onOpenChange]);

  if (items.length === 0) return <>{children}</>;
  return (
    <ContextMenu onOpenChange={handleOpenChange}>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent
        arrow={arrow}
        className="w-44"
        // An action that opens an inline editor (Rename) mounts an input that
        // takes focus; without this the closing menu restores focus to the
        // trigger a moment later, blurring that input and committing it empty.
        onCloseAutoFocus={(e) => e.preventDefault()}
      >
        {items.map((action) => (
          <Fragment key={action.key}>
            {action.separatorBefore && <ContextMenuSeparator />}
            {action.checked !== undefined ? (
              <ContextMenuCheckboxItem
                checked={action.checked}
                disabled={action.disabled}
                className={itemClassName(action)}
                onClick={(e) => { e.stopPropagation(); action.onSelect(); }}
              >
                {itemBody(action)}
              </ContextMenuCheckboxItem>
            ) : (
              <ContextMenuItem
                disabled={action.disabled}
                className={itemClassName(action)}
                onClick={(e) => { e.stopPropagation(); action.onSelect(); }}
              >
                {itemBody(action)}
              </ContextMenuItem>
            )}
          </Fragment>
        ))}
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
  side,
  triggerClassName,
  ariaLabel = "Row actions",
  trigger,
  modal,
  arrow,
  contentClassName,
}: {
  items: RowAction[];
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  align?: "start" | "center" | "end";
  side?: "top" | "right" | "bottom" | "left";
  triggerClassName?: string;
  ariaLabel?: string;
  /** Custom trigger element (rendered asChild) in place of the default ⋮ button. */
  trigger?: ReactElement;
  /** Radix DropdownMenu modal flag (default true). */
  modal?: boolean;
  /** Draw the pointer nub on the menu (see DropdownMenuContent). */
  arrow?: boolean;
  /** Replaces the default `w-44` content width class. */
  contentClassName?: string;
}) {
  if (items.length === 0) return null;
  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange} modal={modal}>
      <DropdownMenuTrigger asChild>
        {trigger ?? (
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
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align={align}
        side={side}
        arrow={arrow}
        className={contentClassName ?? "w-44"}
        // See RowActionsContextMenu: keep the closing menu from stealing focus
        // back off an inline editor the action just opened.
        onCloseAutoFocus={(e) => e.preventDefault()}
      >
        {items.map((action) => (
          <Fragment key={action.key}>
            {action.separatorBefore && <DropdownMenuSeparator />}
            {action.checked !== undefined ? (
              <DropdownMenuCheckboxItem
                checked={action.checked}
                disabled={action.disabled}
                className={itemClassName(action)}
                onClick={(e) => { e.stopPropagation(); action.onSelect(); }}
              >
                {itemBody(action)}
              </DropdownMenuCheckboxItem>
            ) : (
              <DropdownMenuItem
                disabled={action.disabled}
                className={itemClassName(action)}
                onClick={(e) => { e.stopPropagation(); action.onSelect(); }}
              >
                {itemBody(action)}
              </DropdownMenuItem>
            )}
          </Fragment>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
