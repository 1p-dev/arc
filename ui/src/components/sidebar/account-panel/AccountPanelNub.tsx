import { POPUP_ARROW_EDGE } from "@/components/ui/popover";

/** The menus' nub (ui/dropdown-menu.tsx), turned to point left out of the panel's side, in the panel's own colour. */
export function AccountPanelNub({ top }: { top: number }) {
  return (
    <svg
      data-popup-arrow
      aria-hidden="true"
      viewBox="0 -2 20 12"
      width={20}
      height={10}
      className="pointer-events-none absolute block"
      // Laid out unturned: 20 by 10 about its own middle, which stands 4px outside the panel's edge.
      style={{ left: -14, top: top - 5, transform: "rotate(90deg)" }}
    >
      <polygon points="0,-2 10,10 20,-2" fill="hsl(var(--background))" />
      <polyline points="0,0 10,10 20,0" fill="none" stroke={POPUP_ARROW_EDGE} strokeWidth="1" strokeLinejoin="round" />
    </svg>
  );
}
