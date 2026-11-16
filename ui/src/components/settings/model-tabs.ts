export const MODELS_SUB_TABS = [
  {
    key: "default",
    label: "Default",
    path: "/admin/models",
    segment: "",
    description:
      "The models your agents use when nothing more specific applies. The first one answers; the rest are there for when it cannot. Each entry can carry its own thinking level, and that level goes with it.",
  },
  {
    key: "effort",
    label: "Effort",
    path: "/admin/models/effort",
    segment: "effort",
    description:
      "How hard your agents think by default. A routing entry can set its own level for particular work, and a single chat can still be set to think harder or less; the chat's choice wins over both.",
  },
  {
    key: "advanced",
    label: "Advanced Routing",
    path: "/admin/models/routing",
    segment: "routing",
    description:
      "Send particular work to particular models. Rules are read top to bottom and the first one that fits decides, so put the most specific first.",
  },
  {
    key: "simulate",
    label: "Simulate",
    path: "/admin/models/simulate",
    segment: "simulate",
    description:
      "Try a request without sending it, and see which rule catches it and which model would answer.",
  },
  {
    key: "web-search",
    label: "Web Search",
    path: "/admin/models/web-search",
    segment: "web-search",
    description:
      "The search providers your agents search the web with, in the order they are tried. Each runs on its provider's connection.",
  },
] as const;

export type ModelsSubTab = (typeof MODELS_SUB_TABS)[number]["key"];

/**
 * The sub-tab a `/admin/models[/<segment>]` pathname names. Each sub-tab is a
 * real route, so a deep link opens it and the browser Back button walks between
 * them.
 */
export function modelsSubTabFromPath(pathname: string): ModelsSubTab {
  const segment = pathname.replace(/^\/admin\/models\/?/, "").split("/").filter(Boolean)[0]?.toLowerCase() ?? "";
  return MODELS_SUB_TABS.find((tab) => tab.segment === segment)?.key ?? "default";
}

export function modelsSubTabPath(tab: ModelsSubTab): string {
  return MODELS_SUB_TABS.find((entry) => entry.key === tab)?.path ?? "/admin/models";
}

export function modelsSubTabDescription(tab: ModelsSubTab): string {
  return MODELS_SUB_TABS.find((entry) => entry.key === tab)?.description ?? "";
}
