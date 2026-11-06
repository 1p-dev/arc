import type {
  ContextConnectionFromProject,
  ContextConnectionInheritedAccess,
  ContextConnectionInspectItem,
  ContextConnectionLinkPolicy,
} from "@/gateway/contextConnectionsApi";

/**
 * What the Knowledge page offers on a row a project gets from a project above
 * (private-repo/1p/plans/projects/sections/07-project-parents.md, U2): today's access words, which of
 * them the level above allows, and the sentence that says why one is not.
 * Plain about what it is, knowledge passed down, and never a promise of
 * privacy or separation (project-knowledge-copy.test.ts).
 */

/** The rows that can come from a project above: agents never do. */
export type KnowledgeInspectItem = Extract<
  ContextConnectionInspectItem,
  { entityType: "memory" | "workspace" | "source" }
>;

export type KnowledgeEntityType = KnowledgeInspectItem["entityType"];

export type InheritedAccessOption = {
  value: ContextConnectionInheritedAccess;
  label: string;
  /** Under the option: why it is disabled, or what Remove does. */
  reason: string | null;
  disabled: boolean;
};

export function isKnowledgeItem(item: ContextConnectionInspectItem): item is KnowledgeInspectItem {
  return item.entityType !== "agent";
}

/** Today's words for an access level, as the row's control has always said them. */
export function knowledgeAccessLabel(
  access: ContextConnectionLinkPolicy,
  entityType: KnowledgeEntityType,
): string {
  if (entityType === "workspace") {
    return access === "manage" ? "Use and update files" : "Use files";
  }
  return access === "manage" ? "Use and update" : "Use as knowledge";
}

/**
 * How the item reaches the project from above, on a row the project has only
 * from above. A row of the project's own keeps its own control even when the
 * item also comes from above, so it answers null.
 */
export function inheritedOnlyFrom(item: ContextConnectionInspectItem): ContextConnectionFromProject | null {
  if (!isKnowledgeItem(item) || item.membership !== "from_project") return null;
  return item.fromProject ?? null;
}

/** A row the project stopped getting from above: it folds into the removed line. */
export function isRemovedInherited(item: ContextConnectionInspectItem): boolean {
  return inheritedOnlyFrom(item)?.access === "none";
}

function ceilingReason(entityType: KnowledgeEntityType, ceilingProjectName: string, projectName: string): string {
  return entityType === "workspace"
    ? `${ceilingProjectName} only uses these files, so ${projectName} can't update them.`
    : `${ceilingProjectName} only uses this as knowledge, so ${projectName} can't update it.`;
}

/**
 * The choices on an inherited row. Nothing above the level above: Use and
 * update is disabled, naming the level that sets the ceiling, when that level
 * only uses the item. A Fold source has no update level at all.
 */
export function inheritedAccessOptions(
  entityType: KnowledgeEntityType,
  fromProject: ContextConnectionFromProject,
  projectName: string,
): InheritedAccessOption[] {
  const options: InheritedAccessOption[] = [
    { value: "use", label: knowledgeAccessLabel("use", entityType), reason: null, disabled: false },
  ];
  if (entityType !== "source") {
    const capped = fromProject.ceiling === "use";
    options.push({
      value: "manage",
      label: knowledgeAccessLabel("manage", entityType),
      reason: capped ? ceilingReason(entityType, fromProject.ceilingProjectName, projectName) : null,
      disabled: capped,
    });
  }
  options.push({
    value: "none",
    label: "Remove",
    reason: `Stop getting this from ${fromProject.projectName}. You can bring it back.`,
    disabled: false,
  });
  return options;
}

/**
 * What Show sends to bring a removed row back: the most the level above
 * allows, which the runtime stores as following the level above.
 */
export function followAccess(fromProject: ContextConnectionFromProject): ContextConnectionLinkPolicy {
  return fromProject.ceiling === "manage" ? "manage" : "use";
}

export type RemovedInheritedGroup = {
  originId: string;
  originName: string;
  depth: number;
  items: KnowledgeInspectItem[];
};

/** The removed rows, one group per project they come from, nearest level first. */
export function removedInheritedGroups(items: readonly ContextConnectionInspectItem[]): RemovedInheritedGroup[] {
  const groups = new Map<string, RemovedInheritedGroup>();
  for (const item of items) {
    const from = inheritedOnlyFrom(item);
    if (!from || from.access !== "none" || !isKnowledgeItem(item)) continue;
    const group = groups.get(from.projectId) ?? {
      originId: from.projectId,
      originName: from.projectName,
      depth: from.depth,
      items: [],
    };
    group.items.push(item);
    groups.set(from.projectId, group);
  }
  return [...groups.values()].sort(
    (a, b) => a.depth - b.depth || a.originName.localeCompare(b.originName),
  );
}

/**
 * Where the removed lines sit among the rows shown: straight after the rows
 * the project gets from above, in every filter. The runtime lists the rows a
 * project uses first and its Available rows after them all whenever anything
 * comes from above (`sortKnowledgeItems`), and a removed row always comes from
 * above, so that is ahead of the first Available row, or after the last row
 * loaded when there is none. At the foot of every loaded row the line sank
 * out of sight under the default "All" filter (273 rows on the live run,
 * 2026-11-01).
 */
export function removedLinePosition(rows: readonly ContextConnectionInspectItem[]): number {
  const firstAvailable = rows.findIndex((row) => row.membership === "available");
  return firstAvailable === -1 ? rows.length : firstAvailable;
}

/**
 * How many rows the removed lines hold between them. The result count leaves
 * them out: it counts the rows the list shows, and each line says how many it
 * folds ("7 results" over six rows and one removed line, live run, 2026-11-01).
 */
export function removedRowCount(groups: readonly RemovedInheritedGroup[]): number {
  return groups.reduce((count, group) => count + group.items.length, 0);
}
