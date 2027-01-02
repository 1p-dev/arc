import { lazyWithRetry } from "@/lib/lazyWithRetry";
import type { ChatSettingsSection } from "../contract";

/**
 * This chat's Name and picture section (`../tabs.ts`): last under This chat, so the gear still opens on Compaction.
 * Shown only when a chat exists and the runtime supports chat letters and colours.
 */
export const NAME_AND_PICTURE_SECTION: ChatSettingsSection = {
  id: "name-and-picture",
  label: "Name and picture",
  pages: [
    {
      id: "edit",
      label: "Name and picture",
      component: lazyWithRetry(() => import("./ThisChatNameAndPicturePage")),
      appliesTo: (chat) => Boolean(chat.sessionKey) && chat.chatInitialsSupported !== false,
    },
  ],
};
