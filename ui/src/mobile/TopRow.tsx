import type { ReactNode } from "react";
import { SHELL_PHONE_ROW_CLEAR_PX, SHELL_PHONE_ROW_PX } from "@/components/shell/usePhoneShellRow";

export interface TopRowProps {
  /** The sidebar icon at the left (SidebarToggle), the Menu's trigger. */
  toggle: ReactNode;
  /** Where the lane's middle stands; an open chat portals its own controls into it (shell/phone-lane). */
  onLaneSlot: (slot: HTMLDivElement | null) => void;
  /** The assistant's strip in the lane's middle, on a page that has one. */
  assist?: ReactNode;
  /** The status corner at the right (ShellCorner), or null where there is none. */
  corner: ReactNode | null;
  /** Whether the corner shows its full set (a chat route without tabs) or the bell alone. */
  cornerAnchor: "full" | "bell";
}

/**
 * The phone frame's top row (private-repo/1p/plans/mobile-shell/, section 04, "the top row"): today's lane, laid
 * out in the frame as its own row rather than as padding at the top of the page column. The sidebar icon at the left,
 * the page's own controls in the middle, the corner at the right, each a 32px control 10px down
 * (SHELL_PHONE_ROW_PX, private-repo/1p/plans/ui-shell/ B34 and B48). It is the page's own colour, with no border,
 * shadow or blur: the page's wash runs up under it (PhoneFrame).
 */
export function TopRow({ toggle, onLaneSlot, assist = null, corner, cornerAnchor }: TopRowProps) {
  return (
    <div data-phone-top-row className="relative shrink-0" style={{ height: SHELL_PHONE_ROW_PX }}>
      <div data-sidebar-toggle-holder className="absolute left-3 top-2.5 z-50">
        {toggle}
      </div>
      {/* The lane's middle (B48, shell/phone-lane): an open chat's own controls stand here, clear of the icon, on the
          same 10px row. As wide as what it holds; the corner gives way to it. */}
      <div
        ref={onLaneSlot}
        data-shell-phone-lane-slot
        className="pointer-events-none absolute top-2.5 z-50 flex h-8 items-center"
        style={{ left: `${SHELL_PHONE_ROW_CLEAR_PX}px` }}
      />
      {assist}
      {corner ? (
        <div data-shell-corner-layer className="pointer-events-none absolute inset-x-0 top-0 z-30 h-0">
          <div data-shell-corner-anchor={cornerAnchor} className="absolute right-3 top-0 translate-y-2.5">
            {corner}
          </div>
        </div>
      ) : null}
    </div>
  );
}
