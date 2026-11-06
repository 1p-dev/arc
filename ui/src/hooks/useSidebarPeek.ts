import { useEffect, useRef, type RefObject } from "react";

import { useSidebarCollapse } from "@/contexts/SidebarCollapseContext";

/** Resting on the icon this long opens the peek, so passing over it does nothing (ruling 16). */
export const PEEK_OPEN_MS = 250;
/** The pointer has been off the sidebar's box this long before the peek closes (ruling 16). */
export const PEEK_CLOSE_MS = 150;

export interface SidebarPeekOptions {
  /** The one top-left icon (ruling 19). Its on-screen rect arms the open timer; it never moves. */
  iconRef: RefObject<HTMLElement | null>;
  /**
   * The sidebar's aside. Its resting box keeps the peek open. The box is
   * measured from layout (offsetLeft, offsetTop, offsetWidth, offsetHeight),
   * never from getBoundingClientRect, which follows the slide.
   */
  asideRef: RefObject<HTMLElement | null>;
}

interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

const within = (box: Box, x: number, y: number): boolean =>
  x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;

/**
 * The box the aside occupies at rest (transform: none), in viewport pixels:
 * its layout offsets from the row it sits in, placed by that row's rect. The
 * row is not transformed, so its rect is honest; the aside's own is not while
 * it slides, which is what made the first version flap (ruling 17).
 */
export function sidebarRestingBox(aside: HTMLElement): Box {
  const parent = aside.offsetParent;
  let originX = 0;
  let originY = 0;
  if (parent instanceof HTMLElement) {
    const rect = parent.getBoundingClientRect();
    originX = rect.left + parent.clientLeft;
    originY = rect.top + parent.clientTop;
  }
  const left = originX + aside.offsetLeft;
  const top = originY + aside.offsetTop;
  return { left, top, right: left + aside.offsetWidth, bottom: top + aside.offsetHeight };
}

/**
 * The peek (private-repo/1p/plans/ui-shell/ rulings 15 to 17 and 19, ported from the mock):
 * while the sidebar is hidden, resting the pointer on the top-left icon for
 * PEEK_OPEN_MS shows the sidebar over the page; the pointer anywhere inside
 * the sidebar's resting box keeps it there; off the box for PEEK_CLOSE_MS and
 * it goes. Driven by where the pointer is on every pointermove, never by
 * enter and leave events, so the sidebar arriving under the pointer cannot
 * flap it. Touch pointers are ignored (a phone has the drawer, ruling 18).
 * The window losing focus or the tab hiding closes it. Nothing listens while
 * the sidebar is pinned, or while a wide preview has it (B10), and every
 * timer is cleared when it hides, pins or unmounts.
 *
 * A menu opened from inside a peek pins the sidebar first, so the menu never
 * outlives the peek over a hidden, inert sidebar. The aside's click capture
 * pins on an ordinary press (useSidebarRailState), but a menu does not always
 * produce a click: Radix opens a dropdown on pointerdown and sets
 * `pointer-events: none` on body, so the click that follows never reaches the
 * aside (the account menu, a row's dots, the filter), and a right-click
 * raises contextmenu, not click (a row's actions menu, Trash's menu). So the
 * press that opens one pins here: a pointerdown on a popup trigger
 * (`aria-haspopup`) inside the aside, a contextmenu inside it, and a Ctrl or
 * Cmd press, which starts selection on a chat row (B40) and would otherwise
 * leave selection mode running in a sidebar that then slides away.
 *
 * Reads and writes `peeking`, and pins through `setHidden`, in
 * SidebarCollapseContext.
 */
export function useSidebarPeek({ iconRef, asideRef }: SidebarPeekOptions): void {
  const { hidden, overrideHidden, peeking, setPeeking, setHidden } = useSidebarCollapse();
  const peekingRef = useRef(peeking);
  peekingRef.current = peeking;
  // While tabs (a wide preview) hold the sidebar's room it only ever floats: the peek works the same, and every
  // press that would pin it holds the peek open instead, until a press outside it (private-repo/1p/plans/panels/, operator
  // 2026-10-13: "it should only float in this mode no matter what setting the sidebar is in").
  const active = hidden || overrideHidden;
  const floatOnly = overrideHidden;

  useEffect(() => {
    if (!active) return;

    let openTimer: number | null = null;
    let closeTimer: number | null = null;
    // Float-only: a press that opened something inside the peek holds it open until a press outside.
    let held = false;
    const clearTimers = () => {
      if (openTimer !== null) window.clearTimeout(openTimer);
      if (closeTimer !== null) window.clearTimeout(closeTimer);
      openTimer = null;
      closeTimer = null;
    };
    const open = () => {
      peekingRef.current = true;
      setPeeking(true);
    };
    const close = () => {
      held = false;
      peekingRef.current = false;
      setPeeking(false);
    };
    const overIcon = (x: number, y: number) => {
      const icon = iconRef.current;
      return icon !== null && within(icon.getBoundingClientRect(), x, y);
    };
    const overAside = (x: number, y: number) => {
      const aside = asideRef.current;
      return aside !== null && within(sidebarRestingBox(aside), x, y);
    };
    // Keyboard focus inside the open sidebar holds it, whatever the pointer does: closing it under the focus left
    // the focus in an inert column (the 2026-10-13 accessibility audit). Escape, or focus moving out, closes it.
    const focusInside = () => {
      const aside = asideRef.current;
      return aside !== null && aside.contains(document.activeElement);
    };
    const inPortalledPopup = (node: Element | null) =>
      Boolean(node?.closest("[data-radix-popper-content-wrapper], [role='menu'], [role='dialog']"));

    const onPointerMove = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      const isOpen = peekingRef.current;
      const over = isOpen
        ? overAside(event.clientX, event.clientY)
        : overIcon(event.clientX, event.clientY);
      if (held) return;
      if (over) {
        if (closeTimer !== null) {
          window.clearTimeout(closeTimer);
          closeTimer = null;
        }
        if (!isOpen && openTimer === null) {
          openTimer = window.setTimeout(() => {
            openTimer = null;
            open();
          }, PEEK_OPEN_MS);
        }
      } else {
        if (openTimer !== null) {
          window.clearTimeout(openTimer);
          openTimer = null;
        }
        if (isOpen && closeTimer === null && !focusInside()) {
          closeTimer = window.setTimeout(() => {
            closeTimer = null;
            if (!focusInside()) close();
          }, PEEK_CLOSE_MS);
        }
      }
    };
    const onLeaveWindow = () => {
      clearTimers();
      if (peekingRef.current) close();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") onLeaveWindow();
    };

    // Pinning ends the peek in the same commit (SidebarCollapseContext), and
    // the effect then stands down with `active`.
    const pin = () => {
      clearTimers();
      if (floatOnly) {
        held = true;
        return;
      }
      peekingRef.current = false;
      setHidden(false);
    };
    const inPeekingAside = (target: EventTarget | null): target is Element => {
      const aside = asideRef.current;
      return peekingRef.current && aside !== null && target instanceof Element && aside.contains(target);
    };
    // Capture, so it runs before Radix opens anything and before a row's own
    // handlers, none of which it stops or prevents.
    const onPointerDown = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      if (floatOnly && held && peekingRef.current && !inPeekingAside(event.target)) {
        // A press outside a held peek ends it, unless it lands in what the peek opened (a menu is portalled out).
        const target = event.target instanceof Element ? event.target : null;
        if (!target?.closest("[data-radix-popper-content-wrapper], [role='menu'], [role='dialog'], [data-sidebar-toggle]")) close();
        return;
      }
      if (!inPeekingAside(event.target)) return;
      const opener = event.target.closest('[aria-haspopup]:not([aria-haspopup="false"])');
      const opensPopup = opener !== null && asideRef.current!.contains(opener);
      if (opensPopup || event.ctrlKey || event.metaKey) pin();
    };
    const onContextMenu = (event: MouseEvent) => {
      if (inPeekingAside(event.target)) pin();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !peekingRef.current) return;
      // A menu the sidebar opened takes its own Escape first.
      if (document.querySelector("[data-radix-popper-content-wrapper]")) return;
      const hadFocus = focusInside() || iconRef.current === document.activeElement;
      clearTimers();
      close();
      if (hadFocus) iconRef.current?.focus();
    };
    const onFocusOut = (event: FocusEvent) => {
      if (!peekingRef.current) return;
      const aside = asideRef.current;
      const next = event.relatedTarget instanceof Element ? event.relatedTarget : null;
      // Focus moving on inside the sidebar, into a menu it opened, or back to the icon keeps it out.
      if (!aside || !next || aside.contains(next) || inPortalledPopup(next) || next === iconRef.current) return;
      clearTimers();
      close();
    };

    document.addEventListener("pointermove", onPointerMove, { passive: true });
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("contextmenu", onContextMenu, true);
    document.addEventListener("keydown", onKeyDown);
    const aside = asideRef.current;
    aside?.addEventListener("focusout", onFocusOut);
    window.addEventListener("blur", onLeaveWindow);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      clearTimers();
      document.removeEventListener("pointermove", onPointerMove);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("contextmenu", onContextMenu, true);
      document.removeEventListener("keydown", onKeyDown);
      aside?.removeEventListener("focusout", onFocusOut);
      window.removeEventListener("blur", onLeaveWindow);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [active, floatOnly, asideRef, iconRef, setHidden, setPeeking]);
}
