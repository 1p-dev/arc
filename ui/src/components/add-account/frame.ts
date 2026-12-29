/**
 * The Add an account dialog's frame: the house's large dialog, the same as Chat
 * settings' (`chat-settings/frame-layout.ts`, ui-design: "the app in small"),
 * so the two big dialogs share one size, one rail and one phone sheet. On a
 * desktop it is 56rem by 44rem at most, with the groups in a rail in the
 * sidebar's tone and the pane in the page's; on a phone a sheet the whole width
 * and height under the floating row. What only this dialog draws is below.
 */
export {
  BODY_DESKTOP,
  BODY_PHONE,
  FRAME_DESKTOP,
  FRAME_PHONE,
  FRAME_SCROLLER,
  PHONE_HEADER,
  PHONE_STRIP_TAB,
  RAIL,
  RAIL_FRAME,
  RAIL_SECTION_TITLE,
} from "@/components/chat-settings/frame-layout";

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
