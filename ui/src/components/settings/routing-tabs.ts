/**
 * Single source of truth for Admin > AI Providers > Routing & Models (`/admin/routing`).
 *
 * Top-level tabs:
 * - Chat & Rules (`/admin/routing`)
 * - Effort (`/admin/routing/effort`)
 * - Profiles (`/admin/routing/profiles`)
 * - Other Uses (`/admin/routing/other/...`) with clean sub-tabs for Images, Vision & PDFs,
 *   Voice & Audio (Speech, Transcription, Calls, Health), Decisions, Web Search, and Embeddings.
 *
 * Every tab and sub-tab has a real URL so deep links, browser Back, and all 19 legacy
 * redirects (`ui/src/lib/legacy-routes.ts`) land on the exact right surface.
 */

export const ROUTING_BASE_PATH = "/admin/routing";

export const ROUTING_TOP_TABS = [
  {
    key: "chat",
    label: "Chat & Rules",
    path: "/admin/routing",
    description:
      "Default model strategy, Advanced Routing rules, Simulate, and the live “What decides?” resolution trace.",
    prompt:
      "Explain Chat & Rules: how my default strategy, Advanced Routing rules, and active account pool decide which model answers, and how to test a request.",
  },
  {
    key: "effort",
    label: "Effort",
    path: "/admin/routing/effort",
    description:
      "How hard your agents think by default. A routing entry can set its own level for particular work, and a single chat can still override both.",
    prompt:
      "Explain effort in Player One: what changes when an agent thinks harder, what it costs, and when a lower setting is the better choice.",
  },
  {
    key: "profiles",
    label: "Profiles",
    path: "/admin/routing/profiles",
    description:
      "Shared named lists of models used by Account Pools and coding Harnesses, first model first, with what each does when an account reaches its limit.",
    prompt:
      "Explain routing profiles: what a profile is, how Account Pools and Harnesses share them, and what happens when an account reaches its limit.",
  },
  {
    key: "other",
    label: "Other Uses",
    path: "/admin/routing/other/images",
    description:
      "Model order for every non-chat job: Images, Vision & PDFs, Voice & Audio, Decisions, Web Search, and Embeddings.",
    prompt:
      "Explain how Other Uses routing works for images, vision, PDFs, voice, decisions, web search, and embeddings, and how the three availability tiers decide what runs.",
  },
] as const;

export type RoutingTopTab = (typeof ROUTING_TOP_TABS)[number]["key"];

export const OTHER_USES_TABS = [
  {
    key: "images",
    label: "Images",
    path: "/admin/routing/other/images",
    description:
      "The models that create new images, in the order they are tried. Direct and routed accounts appear together under their real service.",
    prompt:
      "Explain image generation: which models create new images and in what order they are tried, how it differs from chat models, and what it costs.",
  },
  {
    key: "vision",
    label: "Vision & PDFs",
    path: "/admin/routing/other/vision",
    description:
      "The models that describe images, videos, and PDFs an agent is sent when its chat model cannot read them itself.",
    prompt:
      "Explain vision and PDF reading: which models describe images, videos, and PDFs in what order, and when a chat model reads them directly instead.",
  },
  {
    key: "voice",
    label: "Voice & Audio",
    path: "/admin/routing/other/voice",
    description:
      "Spoken replies, transcription, live calls, each agent's voice setup, and voice service health checks.",
    prompt:
      "Explain voice and audio routing: which models speak replies, transcribe audio, and handle live calls, and where an agent's own voice wins.",
  },
  {
    key: "decisions",
    label: "Decisions",
    path: "/admin/routing/other/decisions",
    description:
      "The models the decide tool asks typed questions with, answered with probabilities, in the order they are tried when a call names none.",
    prompt:
      "Explain decision models: what the decide tool asks them, when an agent or flow uses one, and which model my installation uses right now.",
  },
  {
    key: "web-search",
    label: "Web Search",
    path: "/admin/routing/other/web-search",
    description:
      "The search providers your agents search the web with, in the order they are tried. Each runs on its provider's connection.",
    prompt:
      "Explain web search: which search providers my agents use and in what order, which account each runs on, and when to change the order.",
  },
  {
    key: "embeddings",
    label: "Embeddings",
    path: "/admin/routing/other/embeddings",
    description:
      "The models that turn text into embeddings for meaning search and the embeddings tool, in the order they are tried.",
    prompt:
      "Explain embedding models: what an embedding model does, how my connected models compare, and what changing the first one affects.",
  },
] as const;

export type OtherUsesTab = (typeof OTHER_USES_TABS)[number]["key"];

export const ROUTING_VOICE_SUB_TABS = [
  {
    key: "speech",
    label: "Speech",
    path: "/admin/routing/other/voice",
    segment: "",
    description:
      "The voices your agents' spoken replies, audio, and chained calls speak with, in the order they are tried. An agent's own voice wins over it.",
    prompt:
      "Explain spoken replies: which provider speaks my agents' replies and calls in what order, which model each uses, and which agents override it.",
  },
  {
    key: "transcription",
    label: "Transcription",
    path: "/admin/routing/other/voice/transcription",
    segment: "transcription",
    description:
      "The models that turn voice notes, recordings, and audio attachments into text, in the order they are tried, plus what a call listens with.",
    prompt:
      "Explain transcription: which models turn voice notes and recordings into text, in what order, and what a live call listens with.",
  },
  {
    key: "calls",
    label: "Calls",
    path: "/admin/routing/other/voice/calls",
    segment: "calls",
    description:
      "The call mode and realtime models, provider switches for calls, and what each agent's calls listen, think, and speak with.",
    prompt:
      "Explain calls: what each agent's calls listen, think, and speak with, what the call mode and realtime models are, and which agents override them.",
  },
  {
    key: "health",
    label: "Health",
    path: "/admin/routing/other/voice/health",
    segment: "health",
    description: "Whether calls can reach the voice service. Each agent's voice and calls live under Calls.",
    prompt: "Explain the voice health checks: what each check verifies, and how to fix one that fails.",
  },
] as const;

export type RoutingVoiceSubTab = (typeof ROUTING_VOICE_SUB_TABS)[number]["key"];

export interface ParsedRoutingRoute {
  topTab: RoutingTopTab;
  otherTab: OtherUsesTab;
  voiceTab: RoutingVoiceSubTab;
}

/** Parse any `/admin/routing/...` pathname into its top tab, Other Uses sub-tab, and Voice sub-tab. */
export function routingRouteFromPath(pathname: string): ParsedRoutingRoute {
  const rest = pathname.replace(/^\/admin\/routing\/?/u, "");
  const segments = rest
    .split("/")
    .map((segment) => segment.trim().toLowerCase())
    .filter(Boolean);

  const first = segments[0] ?? "";
  if (first === "effort") {
    return { topTab: "effort", otherTab: "images", voiceTab: "speech" };
  }
  if (first === "profiles") {
    return { topTab: "profiles", otherTab: "images", voiceTab: "speech" };
  }
  if (first === "other") {
    const second = segments[1] ?? "images";
    const matchedOther = OTHER_USES_TABS.find((tab) => tab.key === second)?.key ?? "images";
    if (matchedOther === "voice") {
      const third = segments[2] ?? "";
      const matchedVoice = ROUTING_VOICE_SUB_TABS.find((tab) => tab.segment === third)?.key ?? "speech";
      return { topTab: "other", otherTab: "voice", voiceTab: matchedVoice };
    }
    return { topTab: "other", otherTab: matchedOther, voiceTab: "speech" };
  }
  return { topTab: "chat", otherTab: "images", voiceTab: "speech" };
}

export function routingTabMeta(parsed: ParsedRoutingRoute): {
  title: string;
  description: string;
  prompt: string;
  assistSurface: string;
} {
  if (parsed.topTab === "other") {
    const other = OTHER_USES_TABS.find((tab) => tab.key === parsed.otherTab) ?? OTHER_USES_TABS[0];
    if (parsed.otherTab === "voice") {
      const voice = ROUTING_VOICE_SUB_TABS.find((tab) => tab.key === parsed.voiceTab) ?? ROUTING_VOICE_SUB_TABS[0];
      return {
        title: "Routing & Models",
        description: voice.description,
        prompt: voice.prompt,
        assistSurface: `Admin › Routing & Models › Other Uses › Voice & Audio › ${voice.label}`,
      };
    }
    return {
      title: "Routing & Models",
      description: other.description,
      prompt: other.prompt,
      assistSurface: `Admin › Routing & Models › Other Uses › ${other.label}`,
    };
  }
  const top = ROUTING_TOP_TABS.find((tab) => tab.key === parsed.topTab) ?? ROUTING_TOP_TABS[0];
  return {
    title: "Routing & Models",
    description: top.description,
    prompt: top.prompt,
    assistSurface: `Admin › Routing & Models › ${top.label}`,
  };
}
