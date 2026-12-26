/**
 * Admin > Voice (`/admin/voice`), split by who a setting is for: an agent, the person in this browser, or every agent on
 * the installation. Each tab is its own route, so a link opens it and Back walks between them; an agent is
 * `/admin/voice?agent=<id>`, and a service's settings open with `/admin/voice/services?open=<part>`.
 */

export const VOICE_PAGE_PATH = "/admin/voice";

/** How the person in this browser talks and listens. */
export const VOICE_YOU_PATH = "/admin/voice/you";

/** Where the services every agent shares are set: what speaks, what turns speech into text, how calls work. */
export const VOICE_SERVICES_PATH = "/admin/voice/services";

export const VOICE_PAGE_TABS = [
  {
    key: "agents",
    label: "Agents",
    path: VOICE_PAGE_PATH,
    description: "What each agent sounds like, and what happens when you call it.",
    prompt:
      "Explain the Agents tab of my Voice page: what the standard voice is, how an agent gets a voice of its own, and the difference between a standard call and a fast call.",
  },
  {
    key: "you",
    label: "You",
    path: VOICE_YOU_PATH,
    description: "How you talk and listen. Kept in this browser.",
    prompt:
      "Explain the You tab of my Voice page: what dictation, voice notes, auto send and continue listening each do, and which of these settings stay in this browser.",
  },
  {
    key: "services",
    label: "Services",
    path: VOICE_SERVICES_PATH,
    description: "What speaks, listens and runs calls. For every agent on this installation.",
    prompt:
      "Explain the Services tab of my Voice page: what speaks for my agents, what turns speech into text, how calls work, what takes over when a service can't serve, and what each costs.",
  },
] as const;

export type VoicePageTab = (typeof VOICE_PAGE_TABS)[number]["key"];

/** The tab a pathname under `/admin/voice` names; anything else is Agents. */
export function voicePageTabFromPath(pathname: string): VoicePageTab {
  const segment = pathname.slice(VOICE_PAGE_PATH.length).split("/").filter(Boolean)[0]?.toLowerCase();
  return VOICE_PAGE_TABS.find((tab) => tab.key === segment)?.key ?? "agents";
}

/** The address of one agent's voice. */
export function agentVoicePath(agentId: string): string {
  return `${VOICE_PAGE_PATH}?agent=${encodeURIComponent(agentId)}`;
}

/** The parts of Services that open in place. The old pages' redirects (`lib/legacy-routes.ts`) name them too. */
export const VOICE_SERVICE_PARTS = ["speaks", "text", "fast-calls", "allowed", "checks"] as const;
export type VoiceServicePart = (typeof VOICE_SERVICE_PARTS)[number];

export function voiceServicePartOf(value: string | null): VoiceServicePart | null {
  return VOICE_SERVICE_PARTS.find((part) => part === value) ?? null;
}
