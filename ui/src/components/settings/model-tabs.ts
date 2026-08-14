export const MODELS_SUB_TABS = [
  {
    key: "default",
    label: "Default",
    path: "/admin/models",
    segment: "",
    description: "Used when no routing rule matches. Primary first, then fallbacks in order.",
  },
  {
    key: "effort",
    label: "Effort",
    path: "/admin/models/effort",
    segment: "effort",
    description:
      "Set instance-wide thinking defaults. Chat-specific effort still wins, followed by per-model, global, agent-specific, then catalogue defaults.",
  },
  {
    key: "advanced",
    label: "Advanced Routing",
    path: "/admin/models/routing",
    segment: "routing",
    description:
      "Rules are checked top to bottom; the first match decides the models. Conditions on a rule must all match. Chats with their own model choice are applied before these rules.",
  },
  {
    key: "simulate",
    label: "Simulate",
    path: "/admin/models/simulate",
    segment: "simulate",
    description:
      "Pretend a request just arrived and see which rule matches and which models would answer.",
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
