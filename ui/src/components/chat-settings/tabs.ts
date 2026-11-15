import { ALL_CHATS_SECTION } from "./all-chats/all-chats-section";
import { COMPACTION_SECTION } from "./compaction/compaction-section";
import type { ChatSettingsArea } from "./contract";
import { MESSAGES_SECTION } from "./messages/messages-section";
import { PINNED_ITEMS_SECTION } from "./pinned/pinned-section";

/**
 * The areas of the chat settings modal, in the order the choice at the top of its side menu shows them, each with
 * its sections, each section a title over its pages (see `contract.ts`). A page is added by one entry in its
 * section's `pages`: its id, its label, its component (a lazy one, through `lazyWithRetry`, keeps its code out of
 * the chat page) and `appliesTo`; a section by one entry in its area's `sections`. The frame (`ChatSettingsDialog`)
 * and the address (`useChatSettingsRoute`) read this list and nothing else about the pages.
 *
 * All chats is the operator's own settings for every chat, there whoever can write in the chat; This chat is the
 * chat the modal was opened from, and what it shows is each page's `appliesTo`. The new chat page has no chat yet, so
 * it is shown All chats alone (`needsChat`), and its gear opens there.
 */
export const CHAT_SETTINGS_AREAS: readonly ChatSettingsArea[] = [
  {
    id: "all",
    label: "All chats",
    description: "These apply to every chat.",
    sections: [ALL_CHATS_SECTION],
  },
  {
    id: "chat",
    label: "This chat",
    description: "These apply to this chat only.",
    needsChat: true,
    sections: [COMPACTION_SECTION, PINNED_ITEMS_SECTION, MESSAGES_SECTION],
  },
];

/**
 * The area the gear, the menu item and the information panel's link open the modal on: This chat. Where it is not shown
 * (the new chat page) the modal opens on the first area it is shown, All chats (`resolvePage`).
 */
export const CHAT_SETTINGS_OPENS_ON = "chat";
