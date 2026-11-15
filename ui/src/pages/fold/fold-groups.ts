import type { FoldRuntimeHealth, FoldRuntimeItem } from "@/gateway/foldApi";

/**
 * How the Fold Community page sorts and filters its indexes. Pure, so the
 * grouping rule is tested without the page.
 */

export type FoldRuntimeGroup = {
  key: string;
  name: string;
  items: FoldRuntimeItem[];
};

/** Each index once: under its one project, under "Shared across projects", or under "Unassigned". */
export function groupFoldRuntimeItems(items: FoldRuntimeItem[]): FoldRuntimeGroup[] {
  const groups = new Map<string, FoldRuntimeGroup>();
  for (const item of items) {
    const projects = item.associations.projects;
    const key =
      projects.length === 1
        ? `project:${projects[0].id}`
        : projects.length > 1
          ? "shared"
          : "unassigned";
    const name =
      projects.length === 1
        ? projects[0].name
        : projects.length > 1
          ? "Shared across projects"
          : "Unassigned";
    const group = groups.get(key) ?? { key, name, items: [] };
    group.items.push(item);
    groups.set(key, group);
  }
  return [...groups.values()]
    .map((group) => ({
      ...group,
      items: [...group.items].sort((a, b) => a.name.localeCompare(b.name)),
    }))
    .sort((a, b) => {
      if (a.key === "shared") return -1;
      if (b.key === "shared") return 1;
      if (a.key === "unassigned") return 1;
      if (b.key === "unassigned") return -1;
      return a.name.localeCompare(b.name);
    });
}

/** The words the page's filter matches: the index, its projects, Memory Spaces, workspaces and sources. */
export function foldItemSearchText(item: FoldRuntimeItem): string {
  return [
    item.name,
    ...item.associations.projects.map((project) => project.name),
    ...item.associations.memory_spaces.map((memory) => memory.title ?? memory.slug),
    ...item.associations.workspaces.map((workspace) => workspace.name),
    ...item.associations.sources.map((source) => source.name),
  ]
    .join(" ")
    .toLocaleLowerCase();
}

export function foldStatusNeedsAttention(status: string | undefined): boolean {
  return (
    status === "indexing_error" ||
    status === "llm_not_available" ||
    status === "semantic_not_available"
  );
}

/** A group's memories: the live count where health has one, else the inventory's. */
export function foldGroupMemoryCount(
  group: FoldRuntimeGroup,
  healthById: Map<string, FoldRuntimeHealth>,
): number {
  return group.items.reduce(
    (total, item) => total + (healthById.get(item.runtime_id)?.memory_count ?? item.memory_count ?? 0),
    0,
  );
}

/** "1 index", "8 indexes". */
export function indexCount(count: number): string {
  return `${count.toLocaleString()} ${count === 1 ? "index" : "indexes"}`;
}
