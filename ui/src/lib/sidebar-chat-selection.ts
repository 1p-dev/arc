/**
 * A selection a Shift-click built. It remembers where the range started and the
 * picks that stood before it, so the next Shift-click from the same anchor can
 * draw the range afresh over those picks (a shorter range drops its own far
 * end, never an earlier pick). It is an ordinary Set to everything else; any
 * other change copies it into a plain Set, which forgets the origin.
 */
class ShiftRangeSelection extends Set<string> {
  constructor(
    keys: Iterable<string>,
    readonly anchorKey: string,
    readonly picksBefore: ReadonlySet<string>,
  ) {
    super(keys);
  }
}

/**
 * The rows from the anchor to the target in display order, both ends included,
 * or null when either is not in the order (then a Shift-click is an ordinary
 * click).
 */
export function sidebarChatRange(
  selectionOrder: readonly string[],
  anchorKey: string | null,
  targetKey: string,
): string[] | null {
  if (!anchorKey) return null;
  const anchorIndex = selectionOrder.indexOf(anchorKey);
  const targetIndex = selectionOrder.indexOf(targetKey);
  if (anchorIndex < 0 || targetIndex < 0) return null;
  return selectionOrder.slice(
    Math.min(anchorIndex, targetIndex),
    Math.max(anchorIndex, targetIndex) + 1,
  );
}

/**
 * One click in selection mode, as in a file manager that has checkboxes:
 * - Shift-click adds the range from the anchor to the row and keeps every chat
 *   already chosen. The anchor stays put, so Shift-clicking again adjusts only
 *   that range.
 * - A click, or Ctrl/Cmd-click, toggles the one row. The caller moves the
 *   anchor to it (`sidebarChatRange` says whether a Shift-click was a range).
 * Used by the sidebar list and by the Trash page.
 */
export function nextSidebarChatSelection({
  selectedKeys,
  selectionOrder,
  sessionKey,
  anchorKey,
  shiftKey,
}: {
  selectedKeys: Set<string>;
  selectionOrder: readonly string[];
  sessionKey: string;
  anchorKey: string | null;
  shiftKey: boolean;
}): Set<string> {
  const range = shiftKey ? sidebarChatRange(selectionOrder, anchorKey, sessionKey) : null;
  if (range && anchorKey) {
    const picksBefore = selectedKeys instanceof ShiftRangeSelection && selectedKeys.anchorKey === anchorKey
      ? selectedKeys.picksBefore
      : selectedKeys;
    return new ShiftRangeSelection([...picksBefore, ...range], anchorKey, picksBefore);
  }

  const next = new Set(selectedKeys);
  if (next.has(sessionKey)) next.delete(sessionKey);
  else next.add(sessionKey);
  return next;
}

export function retainAvailableSidebarChatSelection({
  selectedKeys,
  availableKeys,
  activeKeys,
}: {
  selectedKeys: Set<string>;
  availableKeys: ReadonlySet<string>;
  /** Lower-cased session keys that became ineligible while selection was open. */
  activeKeys: ReadonlySet<string>;
}): Set<string> {
  const next = new Set(
    [...selectedKeys].filter((key) => (
      availableKeys.has(key)
      && !activeKeys.has(key.toLowerCase())
    )),
  );
  return next.size === selectedKeys.size ? selectedKeys : next;
}
