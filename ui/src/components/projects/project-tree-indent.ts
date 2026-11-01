/**
 * How a project tree row sits in each list that draws one (the approved mock,
 * .local/mockups/project-includes/final.html): a child steps 18px in from its
 * parent, and a hairline runs down the row under the centre of its parent's
 * avatar, so a group reads as one. The tree itself is `lib/project-tree.ts`.
 *
 * Each surface keeps its own inset and avatar size, so each has its own
 * numbers. Written out in full because Tailwind only builds class names it
 * can read. A depth past the last level is drawn at the last level.
 */

/** The shared picker (`ProjectPickerPanel`): an 8px inset and a 20px avatar. */
const PICKER = ["pl-2", "pl-[26px] before:left-[18px]", "pl-[44px] before:left-[36px]"] as const;
/** The sidebar's inline picker: a 9px inset and a 16px avatar. */
const SIDEBAR = ["pl-[9px]", "pl-[27px] before:left-[17px]", "pl-[45px] before:left-[35px]"] as const;
/** The sidebar's picker in the phone drawer's popover: an 8px inset and a 16px avatar. */
const POPOVER = ["pl-2", "pl-[26px] before:left-[16px]", "pl-[44px] before:left-[34px]"] as const;
/** A full-width list row (a 16px inset), indented with no hairline. */
const LIST = ["", "pl-[34px]", "pl-[52px]"] as const;

const SURFACES = { picker: PICKER, sidebar: SIDEBAR, popover: POPOVER, list: LIST } as const;

export type ProjectTreeSurface = keyof typeof SURFACES;

const GUIDE =
  "before:pointer-events-none before:absolute before:inset-y-0 before:w-px before:content-['']";
/**
 * A filled row covers its guide: the current or chosen row (`aria-current`),
 * the row the keyboard or pointer is on in a cmdk list (`data-selected`) and a
 * hovered button row. The hairline drawn through the fill read as a stripe
 * across the dark current row (live run, 2026-11-01).
 */
const GUIDE_COVERED =
  "aria-[current=true]:before:hidden data-[selected=true]:before:hidden enabled:hover:before:hidden";
/** The filter menu's hairline tone on a popover. */
const GUIDE_ON_POPOVER = "before:bg-input";
/** The sidebar panel's hairline tone (`SIDEBAR_PANEL_HAIRLINE_TONE`), on the guide. */
const GUIDE_ON_SIDEBAR_PANEL =
  "before:bg-[color-mix(in_srgb,hsl(var(--sidebar-background))_86%,hsl(var(--sidebar-foreground)))]";

/** The classes that indent a row at `depth` (0 = top level) on `surface`; the row must be `relative`. */
export function projectTreeIndentClass(depth: number, surface: ProjectTreeSurface): string {
  const steps = SURFACES[surface];
  const level = Math.max(0, Math.min(Math.floor(depth), steps.length - 1));
  const indent = steps[level];
  if (level === 0 || surface === "list") return indent;
  return `${indent} ${GUIDE} ${surface === "sidebar" ? GUIDE_ON_SIDEBAR_PANEL : GUIDE_ON_POPOVER} ${GUIDE_COVERED}`;
}
