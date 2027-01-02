/**
 * The two shapes of the chat settings frame, as class lists (`ChatSettingsDialog` picks one by the surface).
 *
 * - **Desktop: a large dialog with a rail.** 64.4rem wide and 50.6rem tall at most, and never closer than 2rem to the
 *   window's sides or 3rem to its top and bottom, so it always clears the chat's own controls, which float above
 *   every dialog (z-60, 10px down and 32px tall). It is the app in small: the rail down its left is the sidebar's
 *   tone with the sidebar's rows (the Tabs `rail` variant), the pane is the page's tone with the open tab's title
 *   over it, and the tab's sections sit on surface cards (ui-surfaces: three tones, three tiers). The floating tier
 *   with 20px corners and no border ring, as dialogs and sheets take (ui-surfaces, B36).
 * - **Phone (and the Sidekick panel, which is as narrow): a sheet.** The whole width and the whole height under the
 *   phone's top row (`SHELL_PHONE_ROW_PX`, 44px: the sidebar icon and the chat's controls stand there and the
 *   chat's controls float above dialogs), rising from the bottom over 500ms on the sheet curve (ui-motion), with the
 *   title and close in a header row, the tabs as an underline strip under it, and the home indicator's room kept
 *   under it by the dialog itself (`DialogContent`'s `safeArea="foot"`).
 */

/** The dialog on a desktop. The primitive's centring, entrance and exit stay as they are. */
export const FRAME_DESKTOP =
  "flex h-[min(50.6rem,calc(100dvh-6rem))] max-h-none w-[min(64.4rem,calc(100vw-4rem))] max-w-none flex-row gap-0 overflow-hidden rounded-[20px] border-0 bg-background p-0 shadow-floating sm:rounded-[20px]";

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
  "inset-x-0 bottom-0 top-[44px] flex h-auto max-h-none w-full max-w-none translate-x-0 translate-y-0 flex-col gap-0 overflow-hidden rounded-b-none rounded-t-[20px] border-0 bg-background p-0 shadow-floating sm:rounded-b-none sm:rounded-t-[20px] " +
  "ease-[cubic-bezier(0.32,0.72,0,1)] data-[state=closed]:duration-300 data-[state=open]:duration-500 " +
  "data-[state=open]:!slide-in-from-bottom-full data-[state=open]:!slide-in-from-right-0 data-[state=open]:!zoom-in-100 " +
  "data-[state=closed]:!slide-out-to-bottom-full data-[state=closed]:!slide-out-to-right-0 data-[state=closed]:!zoom-out-100 " +
  "motion-reduce:data-[state=closed]:animate-none motion-reduce:data-[state=open]:animate-none";

/** The rail: the sidebar's tone, its title row's type, its rows. A `QuietScroller`, in its frame. */
export const RAIL_FRAME = "w-56 shrink-0";
export const RAIL = "flex flex-col gap-5 overflow-y-auto bg-sidebar px-3 pb-4 pt-6";

/**
 * The rail's menu, flat (Frank, 2026-11-16: "bit too spacious vertically", then the sections' pages moved into tabs
 * over the pane): one list of items, This chat's, then the All chats line, then All chats', with no titles and no
 * sub-lists. Its rows are 32px (`RAIL_ROW`), as the sidebar's chat rows and the admin rail's items, over the Tabs `rail`
 * variant's 34px, 2px apart (the `rail` list).
 */
export const RAIL_LIST = "flex flex-col";
export const RAIL_ROW = "h-8";

/**
 * A group's title in a rail, as the Add account dialog's chooser draws its groups: the sidebar chat list's headings
 * (12px medium in the muted tone, on the rows' 9px inset, 10px above and 4px below; `SIDEBAR_GROUP_HEADER` and
 * `SIDEBAR_GROUP_HEADING` in sidebar/recent-chats/list-classes.ts) without their hover, since a title is not a control.
 */
export const RAIL_SECTION_TITLE =
  "px-[9px] pb-1 pt-2.5 text-xs font-medium leading-4 tracking-[0.01em] text-muted-foreground";

/**
 * The line over All chats in the rail (`LabelledDivider`, "All chats"), where the one list goes from this chat's
 * settings to those for every chat: on the rows' 9px text inset, with 8px of air above and below it.
 */
export const RAIL_AREA_LINE = "py-2 px-[9px]";

/** The phone's header: the title row, then the menu's rows. */
export const PHONE_HEADER = "shrink-0 bg-background pt-4";

/**
 * The phone's menu: a row of the house's underline tabs per area, This chat's, then the All chats line, then All
 * chats', every item in view, one hairline under them all. A row too narrow for its items scrolls sideways on its own
 * (the tab list's `overflow-x-auto`), never the sheet. Each tab's ring is drawn inside it, which a row would clip.
 */
export const PHONE_SECTIONS = "mt-2 border-b border-border px-4";
/**
 * An area's row of items on a phone: it wraps, so every item shows whole inside the sheet. This chat's four (Organisation
 * came in on 25 Nov 2026) are wider than a 390px phone, and an underline strip scrolls sideways with no bar: the fourth
 * read "Orga", cut at the sheet's edge, with nothing to say there was more. Its labels take about 314px and the strip's
 * 24px gaps 72px more, against 358px of sheet at 390 and 328px at 360, so tighter gaps cannot hold four on one line at
 * 360, and a fade at the edge would lie over a word. A wrapped line sits straight under the one above, the 44px rows'
 * own rhythm, with no gap of its own (the strip's `gap-6` is across only).
 */
export const PHONE_STRIP = "w-auto flex-wrap gap-y-0 overflow-visible border-b-0";
/** The line over All chats on a phone, between the 44px rows: 8px above it and 4px below, over the row of its items. */
export const PHONE_AREA_LINE = "pb-1 pt-2";
/** A strip tab is 44px tall, the phone's touch target (12px above and below its 20px line). */
export const PHONE_STRIP_TAB =
  "pt-3 focus-visible:outline focus-visible:outline-offset-[-2px] focus-visible:ring-0 focus-visible:ring-offset-0";

/** On a phone, the line at the top of the pane that says what the open page applies to, over the page's body. */
export const PHONE_SCOPE = "shrink-0 px-4 pt-4 text-xs leading-4 text-muted-foreground";

/**
 * The open item's pages as tabs, in the pane's header under its title (Frank, 2026-11-16: "into the sticky header"):
 * the house's strip (`ResponsiveTabHeader`), on the pane's tone rather than its card tone, on the pane's inset rather
 * than the page gutter, its hairline the pane's width and its first tab's text on the title's edge. The header does
 * not scroll; the body scrolls under it behind its fade.
 */
export const PANE_TABS_DESKTOP = "mt-3 shrink-0 bg-background pl-8 pr-6";
export const PANE_TABS_PHONE = "mt-2 shrink-0 bg-background px-4";
export const PANE_TABS_ROW = "-ml-2.5 sm:-ml-4";

/**
 * Every scroller in the frame (the open tab's body, a step's body) is a `QuietScroller`, whose bar takes no room, and
 * paints the pane's own opaque tone. Chrome keeps LCD text only over an opaque paint, so at 100 % (Windows' default)
 * it scrolls a transparent scroller without a layer of its own and paints it again, every card, chip and shadow in it,
 * on each frame of the scroll: the Add an account cards stuttered so.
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
export const BODY_PHONE = `${BODY_BASE} px-4 pt-4 pb-8`;
