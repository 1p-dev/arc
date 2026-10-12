import { Fragment, useCallback, useRef, useState, type ComponentType, type ReactElement, type ReactNode } from "react";
import { MoreVertical } from "lucide-react";
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle, DrawerTrigger } from "@/components/ui/drawer";
import { useSurface } from "@/hooks/use-surface";
import {
  ContextMenu,
  ContextMenuCheckboxItem,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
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
  onSelect?: () => void;
  /** Render a searchable or otherwise rich secondary menu. */
  submenu?: (closeMenu: () => void) => ReactNode;
  /** When the submenu opens as a sheet, keep its title for screen readers
   *  only: a picker whose first row says what it is needs no heading. */
  sheetTitleHidden?: boolean;
  submenuClassName?: string;
  submenuArrow?: boolean;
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

/**
 * A submenu's content as a bottom sheet, for a phone and for the Easy Rider
 * side panel. A Radix submenu opens BESIDE its parent and assumes the room
 * for it; a 288 px picker off a 200 px row menu has no such room in a 460 px
 * column or on a phone, and every way of drawing it over the parent instead
 * fought Radix's own pointer logic (two submenus stacked, the operator saw,
 * 2026-09-13). So on those surfaces the item is a plain row that opens the
 * picker in the sheet the phone's model picker already uses; the desktop
 * keeps its side-opening submenu. The sheet lives outside the menu, which
 * closes as the row is chosen. No chevron on the row: a chevron promises a
 * submenu beside it, and a hand would wait for one (operator, 2026-09-13).
 */
export function RowActionSheet({ action, onClose }: { action: RowAction | null; onClose: () => void }) {
  return (
    <Drawer open={action !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DrawerContent className="flex max-h-[85vh] flex-col">
        <DrawerHeader className={action?.sheetTitleHidden ? "sr-only" : "pb-2 text-left"}>
          <DrawerTitle>{action?.label.replace(/…$/, "")}</DrawerTitle>
        </DrawerHeader>
        {/* The pickers size themselves for a submenu: a w-72 box with a list
            capped at max-h-72 that scrolls inside it. In the sheet the box is
            the whole width and the list is the sheet's remaining height,
            scrolling on its own, so there is one scroll and the last row is
            reachable rather than cut off at the sheet's edge under a second,
            outer scroll (operator, 2026-09-13: "the last item of 'move to
            project' is broken and offscreen"). */}
        <div className="flex min-h-0 flex-1 flex-col pb-[calc(env(safe-area-inset-bottom)+0.75rem)] [&>*]:flex [&>*]:min-h-0 [&>*]:w-full [&>*]:max-w-none [&>*]:flex-1 [&>*]:flex-col [&>*]:rounded-none [&_.overflow-y-auto]:min-h-0 [&_.overflow-y-auto]:max-h-none [&_.overflow-y-auto]:flex-1 [&_.overflow-y-auto]:pb-3">
          {action?.submenu?.(onClose)}
        </div>
      </DrawerContent>
    </Drawer>
  );
}

/** Whether submenus open as bottom sheets here (RowActionSheet). */
export function useSubmenusAsSheets(): boolean {
  const { mobile, riderPanel } = useSurface();
  return mobile || riderPanel;
}

function itemClassName(action: RowAction): string | undefined {
  return action.destructive ? "text-destructive focus:text-destructive" : undefined;
}

/**
 * An item's icon, label and hint, as the demo's `.menu-item` draws them
 * (planning/ui-shell B51): the 16px icon muted, 10px before the label, and
 * the hint at 11px. The row's own size comes from the menu primitives. A
 * destructive item's icon keeps the row's red.
 */
function itemBody(action: RowAction): ReactNode {
  const Icon = action.icon;
  return (
    <>
      {Icon && <Icon className={cn("mr-2.5 h-4 w-4 shrink-0", !action.destructive && "text-muted-foreground")} />}
      {action.label}
      {action.hint && <span className="ml-auto pl-3 text-[11px] text-muted-foreground">{action.hint}</span>}
    </>
  );
}

/** Right-click menu for a list row. Wrap the row element; `asChild` keeps the DOM shape. */
export function RowActionsContextMenu({
  items,
  children,
  onOpenChange,
  arrow = false,
  contentClassName,
}: {
  items: RowAction[];
  children: ReactNode;
  onOpenChange?: (open: boolean) => void;
  /** Draw the usual pointer nub at the context-menu origin. */
  arrow?: boolean;
  /** Additional width or layout classes for this menu. */
  contentClassName?: string;
}) {
  const openRef = useRef(false);
  const [menuKey, setMenuKey] = useState(0);
  const handleOpenChange = useCallback((open: boolean) => {
    // Radix can report a cancelled touch gesture as `false` even though the
    // context menu never opened. Forward only real transitions so row-level
    // post-close guards do not swallow the tap that follows that cancellation.
    if (open === openRef.current) return;
    openRef.current = open;
    onOpenChange?.(open);
  }, [onOpenChange]);
  const closeMenu = useCallback(() => {
    if (!openRef.current) return;
    openRef.current = false;
    onOpenChange?.(false);
    // ContextMenu has no controlled `open` prop. Remounting its root resets
    // Radix's internal state without adding an invisible selectable menu item.
    setMenuKey((current) => current + 1);
  }, [onOpenChange]);

  const sheets = useSubmenusAsSheets();
  const [sheetKey, setSheetKey] = useState<string | null>(null);
  const sheetAction = sheets && sheetKey ? items.find((action) => action.key === sheetKey) ?? null : null;

  if (items.length === 0) return <>{children}</>;
  return (
    <>
    <RowActionSheet action={sheetAction} onClose={() => setSheetKey(null)} />
    <ContextMenu key={menuKey} onOpenChange={handleOpenChange}>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent
        arrow={arrow}
        className={cn("w-44", contentClassName)}
        // An action that opens an inline editor (Rename) mounts an input that
        // takes focus; without this the closing menu restores focus to the
        // trigger a moment later, blurring that input and committing it empty.
        onCloseAutoFocus={(e) => e.preventDefault()}
      >
        {items.map((action) => (
          <Fragment key={action.key}>
            {action.separatorBefore && <ContextMenuSeparator />}
            {action.submenu && sheets ? (
              <ContextMenuItem
                disabled={action.disabled}
                className={itemClassName(action)}
                onClick={(e) => { e.stopPropagation(); setSheetKey(action.key); }}
              >
                {itemBody(action)}
                </ContextMenuItem>
            ) : action.submenu ? (
              <ContextMenuSub>
                <ContextMenuSubTrigger disabled={action.disabled} className={itemClassName(action)}>
                  {itemBody(action)}
                </ContextMenuSubTrigger>
                <ContextMenuSubContent
                  arrow={action.submenuArrow}
                  className={action.submenuClassName}
                >
                  {action.submenu(closeMenu)}
                </ContextMenuSubContent>
              </ContextMenuSub>
            ) : action.checked !== undefined ? (
              <ContextMenuCheckboxItem
                checked={action.checked}
                disabled={action.disabled}
                className={itemClassName(action)}
                onClick={(e) => { e.stopPropagation(); action.onSelect?.(); }}
              >
                {itemBody(action)}
              </ContextMenuCheckboxItem>
            ) : (
              <ContextMenuItem
                disabled={action.disabled}
                className={itemClassName(action)}
                onClick={(e) => { e.stopPropagation(); action.onSelect?.(); }}
              >
                {itemBody(action)}
              </ContextMenuItem>
            )}
          </Fragment>
        ))}
      </ContextMenuContent>
    </ContextMenu>
    </>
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
  sheetTitle,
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
  /**
   * On a phone and in the side panel, open the whole menu as a bottom sheet
   * with this title (thumb-sized rows) instead of a dropdown. For a page's
   * own "..." menu, where a dropdown under a strip is a small target.
   */
  sheetTitle?: string;
}) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const resolvedOpen = open ?? uncontrolledOpen;
  const handleOpenChange = useCallback((nextOpen: boolean) => {
    if (open === undefined) setUncontrolledOpen(nextOpen);
    onOpenChange?.(nextOpen);
  }, [onOpenChange, open]);
  const closeMenu = useCallback(() => {
    if (open === undefined) setUncontrolledOpen(false);
    onOpenChange?.(false);
  }, [onOpenChange, open]);

  const sheets = useSubmenusAsSheets();
  const [sheetKey, setSheetKey] = useState<string | null>(null);
  const sheetAction = sheets && sheetKey ? items.find((action) => action.key === sheetKey) ?? null : null;

  if (items.length === 0) return null;
  const defaultTrigger = (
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
  );
  if (sheets && sheetTitle) {
    return (
      <>
      <RowActionSheet action={sheetAction} onClose={() => setSheetKey(null)} />
      <Drawer open={resolvedOpen} onOpenChange={handleOpenChange}>
        <DrawerTrigger asChild>{trigger ?? defaultTrigger}</DrawerTrigger>
        <DrawerContent className="flex max-h-[85vh] flex-col">
          <DrawerHeader className="pb-2 text-left">
            <DrawerTitle>{sheetTitle}</DrawerTitle>
          </DrawerHeader>
          <div
            role="menu"
            aria-label={sheetTitle}
            className="flex min-h-0 flex-1 flex-col overflow-y-auto pb-[calc(env(safe-area-inset-bottom)+0.75rem)]"
          >
            {items.map((action) => (
              <Fragment key={action.key}>
                {action.separatorBefore && <div role="separator" className="my-1 h-px bg-border" />}
                <button
                  type="button"
                  role={action.checked !== undefined ? "menuitemcheckbox" : "menuitem"}
                  aria-checked={action.checked}
                  disabled={action.disabled}
                  className={cn(
                    "flex min-h-11 w-full items-center px-4 text-left text-sm transition-colors hover:bg-accent disabled:opacity-50",
                    itemClassName(action),
                  )}
                  onClick={(e) => {
                    e.stopPropagation();
                    closeMenu();
                    if (action.submenu) setSheetKey(action.key);
                    else action.onSelect?.();
                  }}
                >
                  {itemBody(action)}
                </button>
              </Fragment>
            ))}
          </div>
        </DrawerContent>
      </Drawer>
      </>
    );
  }
  return (
    <>
    <RowActionSheet action={sheetAction} onClose={() => setSheetKey(null)} />
    <DropdownMenu open={resolvedOpen} onOpenChange={handleOpenChange} modal={modal}>
      <DropdownMenuTrigger asChild>
        {trigger ?? defaultTrigger}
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
            {action.submenu && sheets ? (
              <DropdownMenuItem
                disabled={action.disabled}
                className={itemClassName(action)}
                onClick={(e) => { e.stopPropagation(); setSheetKey(action.key); }}
              >
                {itemBody(action)}
                </DropdownMenuItem>
            ) : action.submenu ? (
              <DropdownMenuSub>
                <DropdownMenuSubTrigger disabled={action.disabled} className={itemClassName(action)}>
                  {itemBody(action)}
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent
                  arrow={action.submenuArrow}
                  className={action.submenuClassName}
                >
                  {action.submenu(closeMenu)}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            ) : action.checked !== undefined ? (
              <DropdownMenuCheckboxItem
                checked={action.checked}
                disabled={action.disabled}
                className={itemClassName(action)}
                onClick={(e) => { e.stopPropagation(); action.onSelect?.(); }}
              >
                {itemBody(action)}
              </DropdownMenuCheckboxItem>
            ) : (
              <DropdownMenuItem
                disabled={action.disabled}
                className={itemClassName(action)}
                onClick={(e) => { e.stopPropagation(); action.onSelect?.(); }}
              >
                {itemBody(action)}
              </DropdownMenuItem>
            )}
          </Fragment>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
    </>
  );
}
