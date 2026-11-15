import type { ReactNode } from "react";

/**
 * The agent scope row (the demo's `.scope-row`): the agent switcher, and the
 * filter menu's sliders on the same row at its right edge, where the glyph
 * lines up with the pins below. When the sidebar's menu sits above it, a
 * hairline ends the menu so the row reads as the start of the chats
 * (operator, 2026-10-27), 14px clear of each (Frank, 2026-11-15: "a bit more
 * spacing between manage and agents").
 */
export function SidebarScopeRow({ afterMenu, children }: { afterMenu: boolean; children: ReactNode }) {
  return (
    <>
      {afterMenu && <div data-sidebar-nav-divider aria-hidden="true" className="mx-3 my-3.5 h-px bg-sidebar-border" />}
      <div data-sidebar-scope-row className="flex items-center gap-1 px-2 py-0.5">
        {children}
      </div>
    </>
  );
}
