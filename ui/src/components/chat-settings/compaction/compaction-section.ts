import { lazyWithRetry } from "@/lib/lazyWithRetry";
import type { ChatSettingsSection } from "../contract";

/**
 * The Compaction section of the modal's side menu (`../tabs.ts`): its settings, and its history with "Compact now".
 * Each page's code loads when the page first opens, not with the chat page, through `lazyWithRetry` as every lazy
 * component does (a chunk a deploy has replaced reloads the page once instead of unmounting the app). Every chat Arc
 * runs is compacted, whoever can write in it, so both pages apply to it; a read-only chat shows them and changes
 * nothing. A chat on a coding harness is compacted by its harness, so neither applies there. `?settings=compaction`,
 * the address from before the pages, opens Settings.
 */
export const COMPACTION_SECTION: ChatSettingsSection = {
  id: "compaction",
  label: "Compaction",
  pages: [
    {
      id: "settings",
      label: "Settings",
      component: lazyWithRetry(() => import("./CompactionSettingsPage")),
      appliesTo: (chat) => !chat.harnessChat,
    },
    {
      id: "history",
      label: "History",
      component: lazyWithRetry(() => import("./CompactionHistoryPage")),
      appliesTo: (chat) => !chat.harnessChat,
    },
  ],
};
