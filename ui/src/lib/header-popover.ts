/**
 * The gap below one of the floating status corner's h-8 triggers that its
 * popover opens at (private-repo/1p/plans/ui-shell/ B21): there is no bar edge to land on,
 * so the panel simply hangs 8px under the control. The sidebar's project row
 * hangs its picker by the same gap.
 */
export const CORNER_POPOVER_SIDE_OFFSET = 8;

/**
 * Spread on the content of every popup that opens from the shell's floating
 * row (the corner's widgets, the bell, the sidebar's project row). Every
 * popup is backed by an opaque fill on its Radix wrapper so its text stays
 * sharp on Windows (index.css, `[data-header-popover]`); a popup that also
 * carries `data-shell-corner` keeps its rounded corners over that backing.
 * The name is historical: these popups used to hang off the top bar.
 */
export const HEADER_POPOVER_MARKER = { "data-header-popover": "" } as const;
