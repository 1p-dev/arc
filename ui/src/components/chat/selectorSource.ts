/**
 * Shared look for the chat composer's "source" selectors — the model picker and
 * the agent picker. Both present a small trigger that, while its menu is open,
 * lights up as the menu's source: a white chip with a dark glyph, a chevron that
 * flips, and a panel that pops in with a bit of bounce and points back at the
 * trigger via an arrow nub.
 *
 * Keeping the class fragments here (rather than copy-pasted into each picker)
 * means the two stay visually identical from one definition — change the system
 * in one place.
 */

/**
 * Trigger highlight while its menu is open: white "selected source" chip with a
 * dark glyph. Put this on a button that Radix marks with `data-state=open`
 * (DropdownMenuTrigger / PopoverTrigger via `asChild`).
 */
export const selectorTriggerOpen =
  "data-[state=open]:bg-white data-[state=open]:text-black data-[state=open]:shadow-sm";

const SELECTOR_DURATION = "duration-150";
// Springy overshoot (ease-out-back) for the panel's position bounce.
// Arbitrary-property form, NOT the ease- arbitrary-value shorthand: Tailwind
// flags that one as ambiguous between transition- and animation-timing-function
// (and its content scanner even flags this comment when it spells the class
// out literally, so it is only described here).
const PANEL_EASE = "[transition-timing-function:cubic-bezier(0.34,1.56,0.64,1)]";
// Clean ease-out for the chevron flip -- no overshoot wobble on the glyph.
const CHEVRON_EASE = "[transition-timing-function:cubic-bezier(0.22,1,0.36,1)]";

/**
 * Chevron that flips 180° while the trigger's menu is open. The trigger button
 * needs the `group` class for the `group-data-[state=open]` variant to resolve.
 */
export const selectorChevron =
  `transition-transform ${SELECTOR_DURATION} ${CHEVRON_EASE} group-data-[state=open]:rotate-180`;

/**
 * Panel bounce-in WITHOUT any scale. A scale animation resizes everything inside
 * the panel as it plays -- including the small arrow nub and the row chevrons --
 * which is the "the chevron/nub keeps changing size" complaint. There is no way
 * to scale the panel and not the nub inside it. So we force scale off
 * (`--tw-enter-scale`/`--tw-exit-scale` = 1) and get the bounce purely from a
 * springy *position* overshoot: the panel slides up out of the trigger
 * (`--tw-enter-translate-y`) and the ease-out-back makes it overshoot and settle.
 * Position moves don't resize anything, so the nub/chevron hold their size.
 *
 * tailwindcss-animate maps `duration-*` / `ease-*` onto the animation. Pair with
 * the surface's `arrow` prop so the nub points at the trigger.
 */
export const selectorPanelMotion =
  `${SELECTOR_DURATION} ${PANEL_EASE} data-[state=open]:![--tw-enter-scale:1] data-[state=open]:![--tw-enter-translate-y:0.75rem] data-[state=closed]:![--tw-exit-scale:1]`;

/**
 * Submenu motion: instead of sliding up, the provider's model submenu slides out
 * to the right. It starts shifted left (overlapping the provider panel's edge)
 * and springs rightward into place, so it reads as sliding out from the selected
 * provider row. No scale, so nothing resizes.
 */
export const selectorSubMotion =
  `${SELECTOR_DURATION} ${PANEL_EASE} data-[state=open]:![--tw-enter-scale:1] data-[state=open]:![--tw-enter-translate-y:0] data-[state=open]:![--tw-enter-translate-x:-1.25rem] data-[state=closed]:![--tw-exit-scale:1]`;
