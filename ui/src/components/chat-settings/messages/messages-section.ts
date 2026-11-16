import { lazyWithRetry } from "@/lib/lazyWithRetry";
import type { ChatSettingsSection } from "../contract";

/**
 * This chat's Messages section of the modal's side menu (`../tabs.ts`): how this chat alone shows its messages between
 * agents, over the setting for every chat (Frank, 2026-11-15: a This chat setting with "Use All chats setting" as the
 * default, plus Show, Compact and Hide). One page, so the menu names it by the section. It applies to every chat: one
 * where the setting does not apply (a helper's, another installation's, a coding harness's) says why instead, and a
 * read-only chat shows its choice and changes nothing. Last in This chat, so the gear still opens on Compaction.
 */
export const MESSAGES_SECTION: ChatSettingsSection = {
  id: "messages",
  label: "Messages",
  pages: [
    {
      id: "agents",
      label: "Between agents",
      component: lazyWithRetry(() => import("./ThisChatMessagesPage")),
      appliesTo: () => true,
    },
  ],
};
