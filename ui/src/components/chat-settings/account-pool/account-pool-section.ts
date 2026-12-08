import { lazyWithRetry } from "@/lib/lazyWithRetry";
import type { ChatSettingsSection } from "../contract";

/**
 * This chat's Account pool section of the modal's side menu (`../tabs.ts`), right after Compaction: which pool's
 * accounts run this chat and the helpers it starts, over the pool its agent, project and the Default Pool give it
 * (Frank, 8 Dec 2026: "no setting for it in chat settings?"). One page, so the menu names it by the section; its
 * address is `?settings=account-pool`. A coding harness's chat runs on its harness's own pool (Admin > Harnesses), so
 * the page is left out of it.
 */
export const ACCOUNT_POOL_SECTION: ChatSettingsSection = {
  id: "account-pool",
  label: "Account pool",
  pages: [
    {
      id: "pool",
      label: "Pool",
      component: lazyWithRetry(() => import("./ThisChatAccountPoolPage")),
      appliesTo: (chat) => !chat.harnessChat,
    },
  ],
};
