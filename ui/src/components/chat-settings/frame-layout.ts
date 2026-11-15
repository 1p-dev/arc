/**
 * The two shapes of the chat settings frame, as class lists (`ChatSettingsDialog` picks one by the surface).
 *
 * - **Desktop: a large dialog with a rail.** 56rem wide and 44rem tall at most, and never closer than 2rem to the
 *   window's sides or 3rem to its top and bottom, so it always clears the chat's own controls, which float above
 *   every dialog (z-60, 10px down and 32px tall). It is the app in small: the rail down its left is the sidebar's
 *   tone with the sidebar's rows (the Tabs `rail` variant), the pane is the page's tone with the open tab's title
 *   over it, and the tab's sections sit on surface cards (ui-surfaces: three tones, three tiers). The floating tier
 *   with 20px corners and no border ring, as dialogs and sheets take (ui-surfaces, B36).
 * - **Phone (and the Sidekick panel, which is as narrow): a sheet.** The whole width and the whole height under the
 *   phone's floating row (`SHELL_PHONE_ROW_PX`, 52px: the sidebar icon and the chat's controls stand there and the
 *   chat's controls float above dialogs), rising from the bottom over 500ms on the sheet curve (ui-motion), with the
 *   title and close in a header row, the tabs as an underline strip under it, and the safe area kept clear below.
 */

/** The dialog on a desktop. The primitive's centring, entrance and exit stay as they are. */
export const FRAME_DESKTOP =
  "flex h-[min(44rem,calc(100dvh-6rem))] max-h-none w-[min(56rem,calc(100vw-4rem))] max-w-none flex-row gap-0 overflow-hidden rounded-[20px] border-0 bg-background p-0 shadow-floating sm:rounded-[20px]";

/**
 * The sheet on a phone. It is the dialog with other classes, not the `Sheet` primitive: one content element for both
 * layouts, so a window that crosses the breakpoint keeps the open tab mounted. The primitive centres a dialog and zooms it in from the middle; a sheet stands at the
 * bottom and slides up, so its entrance and exit move on the vertical axis only and do not scale. The primitive's
 * slides and zoom set the same animation variables, and tailwind-merge keeps both sets (it does not know the
 * animation plugin's classes), so the stylesheet's order would decide, and it put the primitive's arbitrary
 * `slide-in-from-top-[48%]` after `slide-in-from-bottom-full`: the overrides are `!important`
 * (e2e/chat-settings-layout.spec.ts reads the variables off the sheet).
 */
export const FRAME_PHONE =
  "inset-x-0 bottom-0 top-[52px] flex h-auto max-h-none w-full max-w-none translate-x-0 translate-y-0 flex-col gap-0 overflow-hidden rounded-b-none rounded-t-[20px] border-0 bg-background p-0 shadow-floating sm:rounded-b-none sm:rounded-t-[20px] " +
  "ease-[cubic-bezier(0.32,0.72,0,1)] data-[state=closed]:duration-300 data-[state=open]:duration-500 " +
  "data-[state=open]:!slide-in-from-bottom-full data-[state=open]:!slide-in-from-right-0 data-[state=open]:!zoom-in-100 " +
  "data-[state=closed]:!slide-out-to-bottom-full data-[state=closed]:!slide-out-to-right-0 data-[state=closed]:!zoom-out-100 " +
  "motion-reduce:data-[state=closed]:animate-none motion-reduce:data-[state=open]:animate-none";

/** The rail: the sidebar's tone, its title row's type, its rows. */
export const RAIL = "flex w-56 shrink-0 flex-col gap-5 overflow-y-auto bg-sidebar px-3 pb-4 pt-6";

/**
 * A section's title in the rail: the sidebar chat list's headings (12px medium in the muted tone, on the rows' 9px
 * inset, 10px above and 4px below; `SIDEBAR_GROUP_HEADER` and `SIDEBAR_GROUP_HEADING` in
 * sidebar/recent-chats/list-classes.ts) without their hover, since a title here is not a control.
 */
export const RAIL_SECTION_TITLE =
  "px-[9px] pb-1 pt-2.5 text-xs font-medium leading-4 tracking-[0.01em] text-muted-foreground";

/**
 * A titled section's pages in the rail: 12px in from the title, so they read as its sub-list (Frank, 2026-11-15:
 * "make settings, history, pinned, add move right a little so it's known it's a sub list"). A step of the spacing
 * scale with no guide line, as the sidebar draws nothing between a heading and its rows. Pages with no title over
 * them (an area of one section, a lone page) stay on the rail's edge.
 */
export const RAIL_SECTION_PAGES = "pl-3";

/**
 * The line over All chats in the rail (`LabelledDivider`, "All chats"), where the one list goes from this chat's
 * settings to those for every chat: on the rows' 9px text inset, 8px more above it than the 12px between sections, so
 * it reads as the break in the list it is.
 */
export const RAIL_AREA_LINE = "mt-2 px-[9px]";

/** The phone's header: the title row, then the rows of pages. */
export const PHONE_HEADER = "shrink-0 bg-background pt-4";

/**
 * The phone's tabs: one row per section, its title in a column at the left as the row's label and its pages as the
 * house's underline tabs beside it, every row in view (no strip that hides pages off its edge), one hairline under
 * them all. Each tab's ring is drawn inside it, which a row would clip.
 */
export const PHONE_SECTIONS = "mt-2 border-b border-border px-4";
export const PHONE_SECTION_ROW_TITLED = "grid grid-cols-[6.5rem_minmax(0,1fr)] items-end gap-x-3";
export const PHONE_SECTION_ROW = "grid grid-cols-1";
export const PHONE_SECTION_TITLE = "truncate py-3 text-xs font-medium leading-5 text-muted-foreground";
/** The line over All chats on a phone, between the rows: 12px above it and 4px below, over the row of its pages. */
export const PHONE_AREA_LINE = "pb-1 pt-3";
export const PHONE_STRIP = "w-auto border-b-0";
/** On a phone, the line at the top of the pane that says what the open page applies to, over the page's body. */
export const PHONE_SCOPE = "shrink-0 px-4 pt-4 text-xs leading-4 text-muted-foreground";
/** A strip tab is 44px tall, the phone's touch target (12px above and below its 20px line). */
export const PHONE_STRIP_TAB =
  "pt-3 focus-visible:outline focus-visible:outline-offset-[-2px] focus-visible:ring-0 focus-visible:ring-offset-0";

/**
 * Every scroller in the frame (the open tab's body, a step's body) paints the pane's own opaque tone. Chrome keeps LCD
 * text only over an opaque paint, so at 100 % (Windows' default) it scrolls a transparent scroller without a layer of
 * its own and paints it again, every card, chip and shadow in it, on each frame of the scroll: the Add an account
 * cards stuttered so (Frank, 2026-11-15; ui-performance, "Scrollers").
 */
export const FRAME_SCROLLER = "overflow-y-auto overscroll-contain bg-background";

/** The open tab's body, which scrolls; its keyboard ring (the panel is a tab stop) is drawn inside it. */
const BODY_BASE = `mt-0 min-h-0 flex-1 ${FRAME_SCROLLER} overflow-x-hidden focus-visible:outline focus-visible:outline-offset-[-2px] focus-visible:ring-0 focus-visible:ring-offset-0`;
/**
 * On a desktop the body scrolls under the pane's title, so its top 1rem fades (ui-surfaces: a scroll-edge fade where
 * content scrolls under a header, in place of a hard line). The fade is a strip of the pane's tone thinning to clear,
 * held at the top as the body scrolls (sticky, the width of the body's padding box) over the body's own 1rem of top
 * padding, so nothing is faded until the body scrolls. A sticky box sticks to the scroller's content edge, inside its
 * padding, hence `top: -1rem`. `isolate` keeps the strip above the body's content and below nothing else; only the
 * desktop's body takes it, since an isolated body with no strip only costs the compositor a pass (about 5 ms a frame
 * on a phone in a trace). Not a `mask-image` on the body: a mask draws the whole body offscreen on every frame of a
 * scroll, and text under it cannot keep LCD antialiasing.
 */
const BODY_EDGE_FADE =
  "before:pointer-events-none before:sticky before:-top-4 before:z-10 before:-mx-8 before:-mt-4 before:block before:h-4 before:bg-[linear-gradient(to_bottom,hsl(var(--background)),hsl(var(--background)/0))] before:content-['']";
export const BODY_DESKTOP = `${BODY_BASE} isolate px-8 pb-8 pt-4 ${BODY_EDGE_FADE}`;
export const BODY_PHONE = `${BODY_BASE} px-4 pt-4 pb-[calc(2rem+var(--safe-bottom))]`;
