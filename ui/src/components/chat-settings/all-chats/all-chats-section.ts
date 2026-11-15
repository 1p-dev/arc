import { lazyWithRetry } from "@/lib/lazyWithRetry";
import type { ChatSettingsSection } from "../contract";

/**
 * All chats, the operator's settings for every chat (Frank, 2026-11-13: "a chat settings area that has all the
 * settings we have already ... and some settings that we dont yet have like a font-size setting"), the one section of
 * its area, so its pages stand directly under the area's name: Display, Security, Messages and Voice, in that order
 * (Frank, 2026-11-15: "Display/Messages/Security", then "put security second in the menu", then "make a voice menu
 * item"). Every page applies whatever chat the modal was opened from, read-only included: these are the operator's,
 * not the chat's. Each page's code loads when it first opens, through `lazyWithRetry`.
 */
export const ALL_CHATS_SECTION: ChatSettingsSection = {
  id: "all",
  label: "All chats",
  pages: [
    {
      id: "display",
      label: "Display",
      component: lazyWithRetry(() => import("./AllChatsDisplayPage")),
      appliesTo: () => true,
    },
    {
      id: "security",
      label: "Security",
      component: lazyWithRetry(() => import("./AllChatsSecurityPage")),
      appliesTo: () => true,
    },
    {
      id: "messages",
      label: "Messages",
      component: lazyWithRetry(() => import("./AllChatsMessagesPage")),
      appliesTo: () => true,
    },
    {
      id: "voice",
      label: "Voice",
      component: lazyWithRetry(() => import("./AllChatsVoicePage")),
      appliesTo: () => true,
    },
  ],
};
