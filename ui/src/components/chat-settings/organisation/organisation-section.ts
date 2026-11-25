import { lazyWithRetry } from "@/lib/lazyWithRetry";
import type { ChatSettingsSection } from "../contract";

/**
 * This chat's Organisation section (`../tabs.ts`): where the Organisation pop-up's Open full map shows Live arc from
 * this chat, over the choice for every chat (Frank, 2026-11-25). One page, so the menu names it by the section.
 */
export const ORGANISATION_SECTION: ChatSettingsSection = {
  id: "organisation",
  label: "Organisation",
  pages: [
    {
      id: "full-map",
      label: "Full map",
      component: lazyWithRetry(() => import("./ThisChatOrganisationPage")),
      appliesTo: () => true,
    },
  ],
};
