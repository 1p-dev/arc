import { useMemo, useRef, useState } from "react";

/**
 * Folding the open lead's helper list away.
 *
 * The sidebar slides a lead's helper chats open under its row. Clicking that
 * row again used to re-open the chat that was already on screen, which did
 * nothing a person could see; it now folds the helper list away, and a second
 * click brings it back (operator, 2026-09-16: "if you're on a lead chat in the
 * sidebar, and it's open, and then you click the same lead chat again, it
 * should close the list of helpers below it").
 *
 * Only the OPEN chat's own row toggles. Every other row -- another lead, a
 * helper, a plain chat, and the stand-in row that holds a helper's parent
 * while the helper is open -- navigates exactly as it did.
 */

/** What a row needs to draw the fold and to say so to a screen reader. */
export type LeadHelperToggle = {
  /** Lower-cased key of the lead whose helper list this toggle belongs to. */
  key: string;
  /** False while the helper list is folded away. */
  expanded: boolean;
  /** Helpers hidden while it is folded, the "More helpers" tail included. */
  hiddenCount: number;
};

/**
 * Does a click on this row fold the open lead's helpers instead of navigating?
 *
 * True only when the row is the open chat, the helper list hangs off that same
 * row (`anchorKey`), and there is something to fold. While a helper is open
 * the list hangs off the root's row instead, so the anchor is not the open
 * chat and clicking the root still opens it.
 */
export function togglesLeadHelpers(
  key: string,
  list: { activeKey?: string | null; anchorKey?: string | null; helperCount: number },
): boolean {
  const open = list.activeKey ? list.activeKey.toLowerCase() : null;
  if (!open || list.helperCount <= 0) return false;
  const anchor = list.anchorKey ? list.anchorKey.toLowerCase() : null;
  return anchor === open && key.toLowerCase() === open;
}

export type LeadHelperCollapse = {
  /** The folded lead, or null while nothing is folded. */
  collapsedKey: string | null;
  isCollapsed: (key: string) => boolean;
  toggle: (key: string) => void;
  /** The lead whose whole helper list is shown, or null for the active window. */
  revealedKey: string | null;
  isRevealed: (key: string) => boolean;
  reveal: (key: string) => void;
};

/**
 * The fold, held for the session in component state: one lead at a time,
 * because one lead's helper list is open at a time, and cleared whenever the
 * open chat changes, so a fold never carries over to the next lead. Nothing is
 * persisted -- the sidebar persists a folder's collapse through `ui.prefs`,
 * not through the browser, and a fold this cheap to redo is not worth a
 * round trip.
 *
 * The reveal is the fold's opposite number and lives in the same state: the
 * helper list shows the active window by default and "More helpers (N)" at
 * its tail; clicking the tail reveals the lead's whole list in place (the
 * sidebar reads the team again with every helper). It used to switch the
 * sidebar's filter to Helpers instead, which reads as nothing happening
 * (operator, 2026-09-16: "when I click it nothing happens"). It clears with
 * the open chat exactly as the fold does.
 *
 * The reset is made at render rather than in an effect: an effect clears a
 * frame late and the next lead's helpers would flash folded on arrival (the
 * blink class of bug fixed across the sidebar on 2026-07-04).
 */
export function useLeadHelperCollapse(activeKey: string | null | undefined): LeadHelperCollapse {
  const openKey = activeKey ? activeKey.toLowerCase() : null;
  const [collapsedKey, setCollapsedKey] = useState<string | null>(null);
  const [revealedKey, setRevealedKey] = useState<string | null>(null);
  const lastOpenKeyRef = useRef<string | null>(openKey);
  let held = collapsedKey;
  let revealed = revealedKey;
  if (lastOpenKeyRef.current !== openKey) {
    lastOpenKeyRef.current = openKey;
    held = null;
    revealed = null;
    if (collapsedKey !== null) setCollapsedKey(null);
    if (revealedKey !== null) setRevealedKey(null);
  }
  const folded = held !== null && held === openKey ? held : null;
  return useMemo(
    () => ({
      collapsedKey: folded,
      isCollapsed: (key: string) => folded !== null && folded === key.toLowerCase(),
      toggle: (key: string) => {
        const wanted = key.toLowerCase();
        setCollapsedKey((previous) => (previous === wanted ? null : wanted));
      },
      revealedKey: revealed,
      isRevealed: (key: string) => revealed !== null && revealed === key.toLowerCase(),
      reveal: (key: string) => setRevealedKey(key.toLowerCase()),
    }),
    [folded, revealed],
  );
}
