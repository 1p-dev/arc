/**
 * Focus rules for a Radix `DropdownMenu` that resting the pointer can open
 * (`AppRailMenuTile`, `AdminRailSection`).
 *
 * Stopping `onOpenAutoFocus` alone is not enough: Radix's menu items focus
 * themselves on `pointermove` and refocus the menu content on `pointerleave`,
 * pulling the caret out of any field the operator is typing in, and a press
 * beside the rows would focus the menu too. While `movesFocus()` is false
 * (opened by resting, or giving way to another menu on the same entry), every
 * one of those handlers calls `preventDefault()` so Radix stands down and the
 * menu never takes focus. When opened by the keyboard or an explicit press,
 * `movesFocus()` is true and the menu keeps Radix's normal focus handling.
 */

type PreventableEvent = Pick<Event, "preventDefault">;

/**
 * Row hover fill for a menu that resting the pointer can open: Radix's own row
 * fill (`focus:bg-accent`) follows focus, which such a menu never takes while
 * opened by resting. Written out in full so Tailwind scans it.
 */
export const HOVER_MENU_ROW = "hover:bg-accent hover:text-accent-foreground";

export interface HoverMenuFocusOptions {
  /** Whether the menu may move focus now: false while opened by resting, true when opened by a key or press. */
  movesFocus: () => boolean;
  /**
   * Element to return focus to on close when `movesFocus()` is true, for a
   * menu whose Radix trigger is a non-focusable anchor rather than the control
   * itself. Omitted when the trigger is the control and Radix's own close
   * focus return should run.
   */
  returnFocusTo?: () => HTMLElement | null | undefined;
}

export interface HoverMenuFocusProps {
  /** Spread onto `DropdownMenuContent`. */
  contentProps: {
    onMouseDown: (event: PreventableEvent) => void;
    onCloseAutoFocus: (event: Event) => void;
  };
  /** Spread onto every `DropdownMenuItem`, heading rows included. */
  itemProps: {
    onPointerMove: (event: PreventableEvent) => void;
    onPointerLeave: (event: PreventableEvent) => void;
  };
}

export function hoverMenuFocus({ movesFocus, returnFocusTo }: HoverMenuFocusOptions): HoverMenuFocusProps {
  const keepFocus = (event: PreventableEvent) => {
    if (!movesFocus()) event.preventDefault();
  };
  // Radix's `MenuContentImpl` takes `onOpenAutoFocus` and honours it, though
  // `DropdownMenuContent`'s TypeScript props omit it. Pinned by `AppRail.test.tsx`
  // and `admin-rail.test.tsx`, so a Radix upgrade that drops it fails there.
  const openAutoFocus: object = { onOpenAutoFocus: keepFocus };
  return {
    contentProps: {
      ...openAutoFocus,
      onMouseDown: keepFocus,
      onCloseAutoFocus: returnFocusTo
        ? (event: Event) => {
            event.preventDefault();
            if (movesFocus()) returnFocusTo()?.focus();
          }
        : keepFocus,
    },
    itemProps: {
      onPointerMove: keepFocus,
      onPointerLeave: keepFocus,
    },
  };
}
