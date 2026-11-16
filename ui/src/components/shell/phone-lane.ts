import { createContext, useContext } from "react";

/**
 * The middle of the phone's floating lane (private-repo/1p/plans/ui-shell/, B48): where the
 * open chat's own controls (preview, information, actions) stand, between the
 * Menu's icon at the left and the bell at the right, on the same row, rather
 * than on a second row under the lane. The phone's corner is the bell alone
 * (mobile shell section 04), so the controls never have to be measured
 * against it.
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
