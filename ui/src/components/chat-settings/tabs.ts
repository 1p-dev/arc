import { ACCOUNT_POOL_SECTION } from "./account-pool/account-pool-section";
import { ALL_CHATS_SECTION, VOICE_SECTION } from "./all-chats/all-chats-section";
import { COMPACTION_SECTION } from "./compaction/compaction-section";
import type { ChatSettingsArea } from "./contract";
import { MESSAGES_SECTION } from "./messages/messages-section";
import { NAME_AND_PICTURE_SECTION } from "./name-and-picture/name-and-picture-section";
import { ORGANISATION_SECTION } from "./organisation/organisation-section";
import { PINNED_ITEMS_SECTION } from "./pinned/pinned-section";

/**
 * The areas of the chat settings modal, in the order its side menu lists them as one flat list, each with its
 * sections, each section one item whose pages are tabs over the pane (see `contract.ts`). A page is added by one entry in its section's `pages`: its
 * id, its label, its component (a lazy one, through `lazyWithRetry`, keeps its code out of the chat page) and
 * `appliesTo`; a section by one entry in its area's `sections`. The frame (`ChatSettingsDialog`) and the address
 * (`useChatSettingsRoute`) read this list and nothing else about the pages.
 *
 * This chat comes first: the chat the modal was opened from, and what it shows is each page's `appliesTo`. Then a
 * labelled line, "All chats", and the operator's own settings for every chat, there whoever can write in the chat
 * (Frank, 2026-11-16: "no more 'all chats \ this chat' switch ... a single list with a divider showing the change").
 * A page in both (Messages) is listed in each, and the line and the pane's title tell them apart. The new chat page has
 * no chat yet, so it is shown All chats alone, under its line (`needsChat`), and its gear opens there.
 */
export const CHAT_SETTINGS_AREAS: readonly ChatSettingsArea[] = [
  {
    id: "chat",
    label: "This chat",
    description: "These apply to this chat only.",
    needsChat: true,
    sections: [
      COMPACTION_SECTION,
      ACCOUNT_POOL_SECTION,
      PINNED_ITEMS_SECTION,
      MESSAGES_SECTION,
      ORGANISATION_SECTION,
      NAME_AND_PICTURE_SECTION,
    ],
  },
  {
    id: "all",
    label: "All chats",
    description: "These apply to every chat.",
    dividerAbove: true,
    pagesInMenu: true,
    sections: [ALL_CHATS_SECTION, VOICE_SECTION],
  },
];

/**
 * The area the gear, the menu item and the information panel's link open the modal on: This chat, the list's first.
 * Where it is not shown (the new chat page) the modal opens on the first area it is shown, All chats (`resolvePage`).
 */
export const CHAT_SETTINGS_OPENS_ON = "chat";
