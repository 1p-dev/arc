import type { ContextConnectionSearchMode } from "@/gateway/contextConnectionsApi";

/**
 * The words for a Knowledge row's search setting
 * (private-repo/1p/plans/memory-space-providers/sections/10-one-registry-of-memory-spaces.md,
 * "Attached, and searched automatically"): whether every search in the
 * project looks in the item, or only a search that asks for it by name. It is
 * about relevance, so the words never say the item is hidden or kept apart.
 */

export type SearchModeOption = {
  value: ContextConnectionSearchMode;
  label: string;
  /** Under the option: what it means for the project's searches. */
  description: string;
};

export function searchModeLabel(mode: ContextConnectionSearchMode): string {
  return mode === "named" ? "Only when asked for" : "Search automatically";
}

/**
 * The two choices. Named on a project holds for the projects below it too, so
 * a project with sub-projects says so.
 */
export function searchModeOptions(hasSubProjects: boolean): SearchModeOption[] {
  return [
    {
      value: "auto",
      label: searchModeLabel("auto"),
      description: "Every search agents run in this project looks here.",
    },
    {
      value: "named",
      label: searchModeLabel("named"),
      description: `Agents search it only when they ask for it by name. What they can do with it stays the same.${
        hasSubProjects ? " Projects below this one do the same." : ""
      }`,
    },
  ];
}

/**
 * What the page says once a change has been read back. Asking for automatic
 * search on an item a level above searches only when named leaves it named,
 * since the runtime takes named from any level above; the row then still
 * reads "Only when asked for" and the notice says why.
 */
export function searchModeNotice(
  itemName: string,
  wanted: ContextConnectionSearchMode,
  shown: ContextConnectionSearchMode | undefined,
): { tone: "success" | "info"; message: string } {
  if (wanted === "auto" && shown === "named") {
    return {
      tone: "info",
      message: `A project above searches ${itemName} only when asked for, so this project does too.`,
    };
  }
  return {
    tone: "success",
    message:
      wanted === "named"
        ? `${itemName} is searched only when asked for.`
        : `${itemName} is searched automatically.`,
  };
}
