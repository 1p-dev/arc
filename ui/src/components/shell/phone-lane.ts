import { createContext, useContext, useLayoutEffect, useRef, useState, type RefObject } from "react";

/**
 * The middle of the phone's floating lane (private-repo/1p/plans/ui-shell/, B48): where the
 * open chat's own controls (preview, information, actions) stand, between the
 * sidebar icon at the left and the status corner at the right, on the same
 * 10px row, rather than on a second row under the lane.
 *
 * Layout owns the lane, so it owns this slot: an element at the lane's left
 * clearance (SHELL_PHONE_ROW_CLEAR_PX), provided while the phone's floating
 * row is on screen (usePhoneShellRow) and null everywhere else: the desktop,
 * Admin, offline reading mode, a full-screen Preview, and any surface outside
 * Layout (the Bootstrap gate, a compact presentation). Thread portals its
 * top-left corner into it when it is there, and keeps its own in-flow band
 * when it is not.
 */
export const PhoneLaneSlotContext = createContext<HTMLElement | null>(null);

export function usePhoneLaneSlot(): HTMLElement | null {
  return useContext(PhoneLaneSlotContext);
}

/** The room the corner keeps between itself and the chat's controls: the floating row's gap (the mock's .float). */
export const PHONE_LANE_GAP_PX = 8;

/**
 * Whether the status corner gives way to the chat's controls in the phone's
 * lane (B48): true when the corner at its full set would reach within
 * PHONE_LANE_GAP_PX of the controls (a 320px phone with the default widgets,
 * or any phone with enough of them ticked). The controls keep their pill; the
 * corner then keeps only the bell and the chevron, so every widget stays one
 * press away in the chevron's menu and its page.
 *
 * Measured, not assumed: the controls' width changes with what the chat
 * offers (no preview without a workspace, the live-call badge) and the
 * corner's with the widgets ticked. The corner is right-anchored, so its full
 * width is read while it shows everything (`data-shell-corner-lean` absent)
 * and remembered while it gives way; `items` names the widgets it would show,
 * and a change to them forgets that width, so the corner shows its new set
 * once and is measured again, rather than deciding on a stale width.
 */
export function usePhoneLaneCornerLean(rootRef: RefObject<HTMLElement>, items: string): boolean {
  const slot = usePhoneLaneSlot();
  const [lean, setLean] = useState(false);
  const fullWidthRef = useRef(0);

  useLayoutEffect(() => {
    fullWidthRef.current = 0;
    const root = rootRef.current;
    if (!slot || !root) {
      setLean(false);
      return;
    }
    const measure = () => {
      const corner = root.getBoundingClientRect();
      if (!root.hasAttribute("data-shell-corner-lean")) fullWidthRef.current = corner.width;
      const controls = slot.getBoundingClientRect();
      const occupied = controls.width > 0;
      setLean(occupied && controls.right + PHONE_LANE_GAP_PX > corner.right - fullWidthRef.current);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    // The slot is as wide as the controls; the corner changes width as its
    // widgets come and go; the lane's row follows the screen's width.
    const observer = new ResizeObserver(measure);
    observer.observe(slot);
    observer.observe(root);
    if (slot.parentElement) observer.observe(slot.parentElement);
    return () => observer.disconnect();
  }, [slot, rootRef, items]);

  return slot ? lean : false;
}
