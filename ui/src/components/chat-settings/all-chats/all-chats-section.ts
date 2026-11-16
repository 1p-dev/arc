import { lazyWithRetry } from "@/lib/lazyWithRetry";
import type { ChatSettingsSection } from "../contract";

/**
 * All chats, the operator's settings for every chat (Frank, 2026-11-13: "a chat settings area that has all the
 * settings we have already ... and some settings that we dont yet have like a font-size setting"), the one section of
 * its area's first, so its pages stand directly under the area's name: Display, Security and Messages, in that order,
 * then Voice, a section of its own with tabs (Frank, 2026-11-15: "Display/Messages/Security", then "put security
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
 * All chats › Voice, after All chats' own pages, one menu item whose pages are tabs over the pane (Frank, 2026-11-16:
 * "the voice modal is very messy, it needs tabs i think"): Calls, the chat's agent's voice on its calls; Voice
 * messages, what the voice options beside the chat input set; All agents, what reaches every agent's calls. It was one
 * page of All chats, so its old address, `all/voice`, opens Calls.
 */
export const VOICE_SECTION: ChatSettingsSection = {
  id: "voice",
  label: "Voice",
  tabbed: true,
  formerPages: ["all/voice"],
  pages: [
    {
      id: "calls",
      label: "Calls",
      component: lazyWithRetry(() => import("./VoiceCallsPage")),
      appliesTo: () => true,
    },
    {
      id: "messages",
      label: "Voice messages",
      component: lazyWithRetry(() => import("./VoiceMessagesPage")),
      appliesTo: () => true,
    },
    {
      id: "all-agents",
      label: "All agents",
      component: lazyWithRetry(() => import("./VoiceAllAgentsPage")),
      appliesTo: () => true,
    },
  ],
};
