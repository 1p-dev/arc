import { lazyWithRetry } from "@/lib/lazyWithRetry";
import type { ChatSettingsSection } from "../contract";

/**
 * All chats, the operator's settings for every chat (Frank, 2026-11-13: "a chat settings area that has all the
 * settings we have already ... and some settings that we dont yet have like a font-size setting"), the one section of
 * its area's first, so its pages stand directly under the area's name: Display, Security and Messages, in that order,
 * then Voice, a section of its own (Frank, 2026-11-15: "Display/Messages/Security", then "put security
 * second in the menu", then "make a voice menu item"). Every page applies whatever chat the modal was opened from, read-only included: these are the operator's,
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
  ],
};

/**
 * All chats › Voice, after All chats' own pages: one page, the chat's agent's voice, Speak back and the way to the rest
 * on the Voice page. It is a section of its own, so every address it had while it was three tabs (`voice/calls`,
 * `voice/messages`, `voice/all-agents`) and the one before that (`all/voice`) still opens it.
 */
export const VOICE_SECTION: ChatSettingsSection = {
  id: "voice",
  label: "Voice",
  tabbed: true,
  formerPages: ["all/voice"],
  // Speak back, on the same page, is this chat's alone.
  description: "The voice applies to every chat with this agent.",
  pages: [
    {
      id: "summary",
      label: "Voice",
      component: lazyWithRetry(() => import("./ChatVoicePage")),
      appliesTo: () => true,
    },
  ],
};
