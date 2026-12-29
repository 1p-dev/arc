import { forwardRef, type HTMLAttributes, type ReactNode } from "react";
import { RowActionsDropdown, type RowAction } from "@/components/RowActionsMenu";
import { RAIL_ANCHOR, RAIL_NUB_PADDING, railMenuAlign, railMenuSideOffset } from "./app-rail-measures";
import type { AppRailPresentation } from "./app-rail-types";
import { useEntryMenuGestures } from "./useEntryMenuGestures";

interface EntryAnchorProps {
  /** From the menu, which is named by this element: by the entry's own name inside it. */
  id?: string;
  gestures: HTMLAttributes<HTMLDivElement>;
  children: ReactNode;
}

/**
 * What the menu hangs from and gives the focus back into. It stands in the place of the menu's trigger and leaves out
 * every other prop a trigger is handed, because those open the menu on a plain press, which here opens the entry.
 */
const EntryAnchor = forwardRef<HTMLDivElement, EntryAnchorProps>(function EntryAnchor({ id, gestures, children }, ref) {
  return (
    <div ref={ref} id={id} className={RAIL_ANCHOR} style={{ WebkitTouchCallout: "none" }} {...gestures}>
      {children}
    </div>
  );
});

export interface AppRailActionsProps {
  /** None: the browser's own menu. */
  actions: RowAction[];
  presentation?: AppRailPresentation;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
}

/**
 * An entry's own menu: by a right-click, a long press or the keyboard's menu key. It opens beside the entry with its
 * nub on it, wherever in the entry the press was, so it isn't the shared right-click menu, which opens at the pointer.
 *
 * It wraps the entry alone and not its small menu of pages: React would hand that menu's presses on to here, and a long
 * press on a page would open this one.
 */
export function AppRailActions({ actions, presentation = "desktop", onOpenChange, children }: AppRailActionsProps) {
  const { open, setOpen, gestures } = useEntryMenuGestures(onOpenChange);
  if (actions.length === 0) return <>{children}</>;
  return (
    <RowActionsDropdown
      items={actions}
      open={open}
      onOpenChange={setOpen}
      side="right"
      sideOffset={railMenuSideOffset(presentation)}
      align={railMenuAlign(actions)}
      arrow
      arrowPadding={RAIL_NUB_PADDING}
      trigger={<EntryAnchor gestures={gestures}>{children}</EntryAnchor>}
    />
  );
}
