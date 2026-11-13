/**
 * The control that opened the chat settings modal, so focus can go back to it
 * when the modal closes. Plain module state: the opener (the gear, a menu item,
 * a link) and the dialog are different components, and only one modal is ever
 * open.
 */
let opener: HTMLElement | null = null;

/** Remembers where focus returns to; null when there is no control to return to. */
export function rememberChatSettingsOpener(element: HTMLElement | null | undefined): void {
  opener = element ?? null;
}

/** The opener, once. Null when it is gone (a menu item leaves with its menu) or there was none. */
export function takeChatSettingsOpener(): HTMLElement | null {
  const element = opener;
  opener = null;
  return element?.isConnected ? element : null;
}
