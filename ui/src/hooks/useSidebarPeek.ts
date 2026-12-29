import { useEffect, useRef, type RefObject } from "react";

import { useSidebarCollapse } from "@/contexts/SidebarCollapseContext";
import { isInMacCaptionCorner } from "@/lib/sidekick-desktop-window";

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
  /**
   * The app rail's place, where there is one. The icon stands on it and not on the aside, so the two boxes keep the
   * peek open as one: otherwise the list would close and open again under a pointer resting on the icon.
   */
  railRef?: RefObject<HTMLElement | null>;
  /** The rail is off the page too and floats out with the list, so what is pressed or focused in it counts as inside. */
  railFloats?: boolean;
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
export function useSidebarPeek({ iconRef, asideRef, railRef, railFloats = false }: SidebarPeekOptions): void {
  const { hidden, overrideHidden, peeking, setPeeking, setHidden } = useSidebarCollapse();
  const peekingRef = useRef(peeking);
  peekingRef.current = peeking;
  // Float-only: a press that opened something inside the peek holds it open until a press outside. The hold ends with
  // the peek, whoever closed it (a link in the float does, from outside this hook), or the icon would not open it again.
  const heldRef = useRef(false);
  if (!peeking) heldRef.current = false;
  // While tabs (a wide preview) hold the sidebar's room it only ever floats: the peek works the same, and every
  // press that would pin it holds the peek open instead, until a press outside it (private-repo/1p/plans/panels/, operator
  // 2026-10-13: "it should only float in this mode no matter what setting the sidebar is in").
  const active = hidden || overrideHidden;
  const floatOnly = overrideHidden;
  const syncShieldRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!active) return;

    let openTimer: number | null = null;
    let closeTimer: number | null = null;
    heldRef.current = false;
    const setShield = (on: boolean) => {
      if (on) document.documentElement.dataset.sidebarPeekShield = "true";
      else delete document.documentElement.dataset.sidebarPeekShield;
    };
    const clearTimers = () => {
      if (openTimer !== null) window.clearTimeout(openTimer);
      if (closeTimer !== null) window.clearTimeout(closeTimer);
      openTimer = null;
      closeTimer = null;
    };
    const overIcon = (x: number, y: number) => {
      const icon = iconRef.current;
      return icon !== null && within(icon.getBoundingClientRect(), x, y);
    };
    const overAside = (x: number, y: number) =>
      [asideRef.current, railRef?.current].some((part) => part && within(sidebarRestingBox(part), x, y));
    const inFloat = (node: Node | null) =>
      Boolean(asideRef.current?.contains(node) || (railFloats && railRef?.current?.contains(node)));
    // Keyboard focus inside the open sidebar holds it, whatever the pointer does: closing it under the focus left
    // the focus in an inert column. Escape, or focus moving out, closes it.
    const focusInside = () => inFloat(document.activeElement);
    const inPortalledPopup = (node: Element | null) =>
      Boolean(node?.closest("[data-radix-popper-content-wrapper], [role='menu'], [role='dialog']"));
    const inOpenMenuOrDialog = (node: Element | null) =>
      Boolean(node?.closest("[role='menu'], [role='dialog']"));

    // Out-of-process tab iframes (opaque sandboxed apps such as Live arc, or cross-site pages) swallow pointer moves
    // and never fire pointerout on the parent document when the pointer crosses directly from the floating sidebar into
    // the frame. Lower iframes out of pointer hit-testing only while watching an open dwell or an unheld float before
    // the close grace starts; the very first move off the float arms PEEK_CLOSE_MS and lifts the shield at once so
    // clicks and typing inside the frame work untouched.
    const syncShield = () => {
      const watchingOpen = openTimer !== null;
      const watchingPeek = peekingRef.current && !heldRef.current && closeTimer === null && !focusInside();
      setShield(watchingOpen || watchingPeek);
    };
    syncShieldRef.current = syncShield;
    syncShield();

    const open = () => {
      peekingRef.current = true;
      setPeeking(true);
      syncShield();
    };
    const close = () => {
      heldRef.current = false;
      peekingRef.current = false;
      setPeeking(false);
      syncShield();
    };

    const cancelOpen = () => {
      if (openTimer !== null) {
        window.clearTimeout(openTimer);
        openTimer = null;
      }
      syncShield();
    };
    const scheduleClose = () => {
      cancelOpen();
      if (peekingRef.current && !heldRef.current && closeTimer === null && !focusInside()) {
        closeTimer = window.setTimeout(() => {
          closeTimer = null;
          if (!focusInside()) close();
          else syncShield();
        }, PEEK_CLOSE_MS);
      }
      syncShield();
    };

    const onPointerMove = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      const isOpen = peekingRef.current;
      const target = event.target instanceof Element ? event.target : null;
      const over = isOpen
        ? overAside(event.clientX, event.clientY) ||
          inOpenMenuOrDialog(target) ||
          isInMacCaptionCorner(document, event.clientX, event.clientY)
        : overIcon(event.clientX, event.clientY);
      if (heldRef.current) return;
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
        syncShield();
      } else {
        scheduleClose();
      }
    };
    // A page inside an open tab is its own frame, so pointer moves inside it never reach this document. Leaving the
    // document (or stepping onto an iframe outside the float) arms the same close timer; coming back in time cancels it.
    const onPointerOut = (event: PointerEvent) => {
      if (event.pointerType === "touch" || heldRef.current) return;
      const next = event.relatedTarget;
      const leftForFrame =
        next === null ||
        !(next instanceof Node) ||
        next.ownerDocument !== document ||
        (next instanceof Element && next.tagName === "IFRAME" && !inFloat(next) && !iconRef.current?.contains(next));
      if (!leftForFrame) return;
      // On macOS Sidekick, hovering the native traffic lights in 0..84 x 0..48
      // can leave the web view without leaving the floating sidebar.
      if (peekingRef.current && isInMacCaptionCorner(document, event.clientX, event.clientY)) return;
      if (peekingRef.current) scheduleClose();
      else cancelOpen();
    };
    const onLeaveWindow = () => {
      clearTimers();
      if (peekingRef.current) close();
      else syncShield();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") onLeaveWindow();
    };

    // Pinning ends the peek in the same commit (SidebarCollapseContext), and
    // the effect then stands down with `active`.
    const pin = () => {
      clearTimers();
      if (floatOnly) {
        heldRef.current = true;
        syncShield();
        return;
      }
      peekingRef.current = false;
      setHidden(false);
      syncShield();
    };
    const inPeekingAside = (target: EventTarget | null): target is Element =>
      peekingRef.current && target instanceof Element && inFloat(target);
    // Capture, so it runs before Radix opens anything and before a row's own
    // handlers, none of which it stops or prevents.
    const onPointerDown = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      if (floatOnly && heldRef.current && peekingRef.current && !inPeekingAside(event.target)) {
        // A press outside a held peek ends it, unless it lands in what the peek opened (a menu is portalled out).
        const target = event.target instanceof Element ? event.target : null;
        if (!target?.closest("[data-radix-popper-content-wrapper], [role='menu'], [role='dialog'], [data-sidebar-toggle]")) close();
        return;
      }
      if (!inPeekingAside(event.target)) return;
      const opener = event.target.closest('[aria-haspopup]:not([aria-haspopup="false"])');
      const opensPopup = opener !== null && inFloat(opener);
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
    const onFocusIn = () => {
      syncShield();
    };
    const onFocusOut = (event: FocusEvent) => {
      if (!peekingRef.current) return;
      const next = event.relatedTarget instanceof Element ? event.relatedTarget : null;
      // Focus moving on inside the sidebar, into a menu it opened, or back to the icon keeps it out.
      if (!next || inFloat(next) || inPortalledPopup(next) || next === iconRef.current) return;
      clearTimers();
      close();
    };

    document.addEventListener("pointermove", onPointerMove, { passive: true });
    document.addEventListener("pointerout", onPointerOut, { passive: true });
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("contextmenu", onContextMenu, true);
    document.addEventListener("keydown", onKeyDown);
    const floating = [asideRef.current, railFloats ? railRef?.current : null];
    for (const part of floating) {
      part?.addEventListener("focusin", onFocusIn);
      part?.addEventListener("focusout", onFocusOut);
    }
    window.addEventListener("blur", onLeaveWindow);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      clearTimers();
      syncShieldRef.current = null;
      setShield(false);
      document.removeEventListener("pointermove", onPointerMove);
      document.removeEventListener("pointerout", onPointerOut);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("contextmenu", onContextMenu, true);
      document.removeEventListener("keydown", onKeyDown);
      for (const part of floating) {
        part?.removeEventListener("focusin", onFocusIn);
        part?.removeEventListener("focusout", onFocusOut);
      }
      window.removeEventListener("blur", onLeaveWindow);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [active, floatOnly, asideRef, iconRef, railRef, railFloats, setHidden, setPeeking]);

  // Keep the iframe shield aligned when peeking changes from outside this hook
  // (e.g. SidebarToggle opening the float on a click, or a rail link closing it).
  useEffect(() => {
    if (!active) return;
    syncShieldRef.current?.();
  }, [active, peeking]);
}
