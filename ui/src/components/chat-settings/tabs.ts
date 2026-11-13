import type { ChatSettingsTab } from "./contract";

/**
 * The tabs of the chat settings modal, in the order the strip shows them. A
 * tab is added by one entry here: its id, its label, its component (a lazy one
 * keeps its code out of the chat page) and `appliesTo` (see `contract.ts`). The
 * frame (`ChatSettingsDialog`) reads this list and nothing else about its tabs.
 * While the list is empty nothing offers the modal: no gear, no menu item and
 * no link.
 */
export const CHAT_SETTINGS_TABS: readonly ChatSettingsTab[] = [];
