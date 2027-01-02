/**
 * The Add an account dialog's frame: shares the rail, scroller and phone sheet
 * with Chat settings (`chat-settings/frame-layout.ts`, ui-design: "the app in
 * small"), while keeping its own 56rem by 44rem desktop cap (Chat settings is
 * 15% larger). On a phone it is a sheet the whole width and height under the
 * floating row. What only this dialog draws is below.
 */
export {
  BODY_DESKTOP,
  BODY_PHONE,
  FRAME_PHONE,
  FRAME_SCROLLER,
  PHONE_HEADER,
  PHONE_STRIP_TAB,
  RAIL,
  RAIL_FRAME,
  RAIL_SECTION_TITLE,
} from "@/components/chat-settings/frame-layout";

/** The dialog on a desktop: keeps 56rem by 44rem at most. */
export const FRAME_DESKTOP =
  "flex h-[min(44rem,calc(100dvh-6rem))] max-h-none w-[min(56rem,calc(100vw-4rem))] max-w-none flex-row gap-0 overflow-hidden rounded-[20px] border-0 bg-background p-0 shadow-floating sm:rounded-[20px]";

/**
 * The results: a size container, so the cards take two columns from 34rem of
 * room (the desktop pane; a phone keeps one), whatever the window is.
 */
export const RESULTS = "space-y-8 [container-name:add-account-results] [container-type:inline-size]";
export const CARD_GRID = "grid grid-cols-1 gap-3 [@container_add-account-results_(min-width:34rem)]:grid-cols-2";

/**
 * A later step's body: the form beside what the provider brings from 44rem of
 * room, stacked on a phone with the form first.
 */
export const STEP_BODY = "[container-name:add-account-step] [container-type:inline-size]";
export const STEP_COLUMNS =
  "grid grid-cols-1 gap-x-8 gap-y-8 [@container_add-account-step_(min-width:44rem)]:grid-cols-[minmax(0,1fr)_16rem]";
