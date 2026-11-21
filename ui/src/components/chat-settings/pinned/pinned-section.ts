import { lazyWithRetry } from "@/lib/lazyWithRetry";
import type { ChatSettingsSection } from "../contract";

/**
 * The Pinned items section of the modal's side menu (`../tabs.ts`): what is pinned, and adding a file or a text
 * (Frank, 2026-11-13: "pinned is split into what's pinned, and adding new pins"). Each page's code loads when it first
 * opens, through `lazyWithRetry`. Its title is "Pinned items", never "Pins" or the bare "Pin", which in the chat's
 * menu pins a chat to the sidebar. A read-only chat has only the list, so the section stands as one item named
 * "Pinned items". It was the "pinned-items" tab, so that address still opens it.
 */
export const PINNED_ITEMS_SECTION: ChatSettingsSection = {
  id: "pinned",
  label: "Pinned items",
  formerIds: ["pinned-items"],
  pages: [
    {
      id: "items",
      label: "Pinned",
      component: lazyWithRetry(() => import("./PinnedItemsPage")),
      // Every chat Arc runs can hold pinned items; a read-only chat shows them and changes none. A harness takes no
      // pins (lib/harness-agent-features.ts), so its chat has none.
      appliesTo: (chat) => !chat.harnessChat,
    },
    {
      id: "add",
      label: "Add",
      component: lazyWithRetry(() => import("./AddPinnedItemPage")),
      appliesTo: (chat) => !chat.readOnly && !chat.harnessChat,
    },
  ],
};
