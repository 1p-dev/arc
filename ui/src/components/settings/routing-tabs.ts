/**
 * Single source of truth for Admin > AI Providers > Routing & Models (`/admin/routing`).
 *
 * Top-level tabs:
 * - Chat & Rules (`/admin/routing`)
 * - Effort (`/admin/routing/effort`)
 * - Profiles (`/admin/routing/profiles`)
 * - Other Uses (`/admin/routing/other/...`) with clean sub-tabs for Images, Vision & PDFs,
 *   Decisions, Web Search, and Memory search. Voice has a page of its own (`/admin/voice`).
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
      "Explain effort in Arc: what changes when an agent thinks harder, what it costs, and when a lower setting is the better choice.",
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
      "Model order for every non-chat job: Images, Vision & PDFs, Decisions, Web Search, and Memory search.",
    prompt:
      "Explain how Other Uses routing works for images, vision, PDFs, decisions, web search, and embeddings, and how the three availability tiers decide what runs.",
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
    label: "Memory search",
    path: "/admin/routing/other/embeddings",
    description: "Turns text into numbers so memory can find things by meaning.",
    prompt:
      "Explain embedding models: what an embedding model does, how my connected models compare, and what changing the first one affects.",
  },
] as const;

export type OtherUsesTab = (typeof OTHER_USES_TABS)[number]["key"];

export interface ParsedRoutingRoute {
  topTab: RoutingTopTab;
  otherTab: OtherUsesTab;
}

/** Parse any `/admin/routing/...` pathname into its top tab and Other Uses sub-tab. */
export function routingRouteFromPath(pathname: string): ParsedRoutingRoute {
  const rest = pathname.replace(/^\/admin\/routing\/?/u, "");
  const segments = rest
    .split("/")
    .map((segment) => segment.trim().toLowerCase())
    .filter(Boolean);

  const first = segments[0] ?? "";
  if (first === "effort") {
    return { topTab: "effort", otherTab: "images" };
  }
  if (first === "profiles") {
    return { topTab: "profiles", otherTab: "images" };
  }
  if (first === "other") {
    const second = segments[1] ?? "images";
    const matchedOther = OTHER_USES_TABS.find((tab) => tab.key === second)?.key ?? "images";
    return { topTab: "other", otherTab: matchedOther };
  }
  return { topTab: "chat", otherTab: "images" };
}

export function routingTabMeta(parsed: ParsedRoutingRoute): {
  title: string;
  description: string;
  prompt: string;
  assistSurface: string;
} {
  if (parsed.topTab === "other") {
    const other = OTHER_USES_TABS.find((tab) => tab.key === parsed.otherTab) ?? OTHER_USES_TABS[0];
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
