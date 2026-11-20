import { MemorySpaceRefusal } from "../memory-space-registry/refusal.js";
import { knowledgeAccessCovers } from "../projects/knowledge-inheritance-rule.js";
import { parseKnowledgeItemId, parseKnowledgeItemType } from "../projects/knowledge-item-ref.js";
import { projectRefusalAnswer } from "../projects/project-refusal.js";
import { PROJECT_MAX_DEPTH } from "../projects/types.js";
import {
  ContextConnectionsError,
  type ContextConnectionFromProject,
  type ContextConnectionInspectItem,
  type ContextConnectionInspectTotals,
  type ContextConnectionKnowledgeMembership,
  type ContextConnectionLinkPolicy,
  type ContextConnectionMembershipFilter,
  type ContextConnectionsInheritanceUpdateInput,
} from "./types.js";

/**
 * Knowledge a project gets from the projects above it, as the context
 * connections service shows and changes it (private-repo/1p/plans/projects/sections/07-project-parents.md
 * C7). The rule itself lives in `projects/knowledge-inheritance-rule.ts`; this
 * only shapes rows and validates the `inheritance_update` request.
 */

export type KnowledgeItemKind = "memory" | "workspace" | "source";

/** One item that reaches the project from above, removed ones included. */
export type ConnectionInheritedItem = ContextConnectionFromProject & { itemId: string };

export type ConnectionInheritanceUpdate = {
  projectId: string;
  itemType: KnowledgeItemKind;
  itemId: string;
  passOn?: boolean;
  access?: "use" | "manage" | "none";
  searchMode?: "auto" | "named";
};

export type ConnectionInheritanceUpdateResult = {
  projectId: string;
  itemType: KnowledgeItemKind;
  itemId: string;
  passOn: boolean;
  searchMode: "auto" | "named";
  access: "use" | "manage" | "none" | null;
  affectedProjectIds: string[];
};

/** The row state `linkMembership` computes for a direct, Global or unconnected row. */
export type LinkRowState = {
  linked: boolean;
  membership: "direct" | "inherited" | "available";
  mutable: boolean;
  linkPolicy: ContextConnectionLinkPolicy;
  projectLinkPolicy: ContextConnectionLinkPolicy | null;
  globalLinkPolicy: ContextConnectionLinkPolicy | null;
  global: boolean;
};

export type KnowledgeRowState = Omit<LinkRowState, "membership"> & {
  membership: ContextConnectionKnowledgeMembership;
  fromProject?: ContextConnectionFromProject;
};

/**
 * Fold what reaches the project from above into a row. A row of the project's
 * own (a project link, Global too or not) stays as it is and carries
 * `fromProject`, and its project policy for the access preview is the higher
 * of the two. A row reached from above is `from_project`, cannot be removed
 * through `bulk_update`, and stays listed when this project removed it; when
 * the item is also Global it keeps its Global policy beside that. Only a
 * Global row whose Global access already covers everything the level above
 * could give stays a plain Global row: there is nothing left to choose.
 */
export function knowledgeRowState(state: LinkRowState, from: ConnectionInheritedItem | undefined): KnowledgeRowState {
  if (!from) {
    return state;
  }
  const { itemId: _itemId, ...fromProject } = from;
  if (state.projectLinkPolicy !== null) {
    return {
      ...state,
      projectLinkPolicy: from.access === "manage" ? "manage" : state.projectLinkPolicy,
      fromProject,
    };
  }
  if (state.globalLinkPolicy !== null && knowledgeAccessCovers(state.globalLinkPolicy, from.ceiling)) {
    return state;
  }
  const access = from.access === "none" ? null : from.access;
  return {
    ...state,
    linked: access !== null || state.globalLinkPolicy !== null,
    membership: "from_project",
    mutable: false,
    linkPolicy: access ?? state.globalLinkPolicy ?? from.ceiling,
    projectLinkPolicy: access,
    fromProject,
  };
}

/**
 * The pass-on switch, only on a project that has sub-projects and only on a
 * row the project has through a project: its own link, or one it gets from
 * above, Global too or not. A row that is only Global has none, since Global
 * already reaches every project and is never passed down.
 */
export function passOnField(
  state: KnowledgeRowState,
  itemId: string,
  passOnOff: ReadonlySet<string> | null,
): { passOn?: boolean } {
  const throughProject = state.projectLinkPolicy !== null || state.fromProject !== undefined;
  if (!passOnOff || !state.linked || !throughProject) {
    return {};
  }
  return { passOn: !passOnOff.has(itemId) };
}

/**
 * The `linked` filter keeps every row that reaches the project from above,
 * removed ones included; `available` never lists them, because they are not
 * unconnected, only switched off.
 */
export function knowledgeMembershipMatches(
  item: { linked: boolean; membership: string },
  filter: ContextConnectionMembershipFilter,
): boolean {
  if (filter === "all") {
    return true;
  }
  const fromProject = item.membership === "from_project";
  return filter === "linked" ? item.linked || fromProject : !item.linked && !fromProject;
}

/**
 * A row the project stopped getting from above. The list folds it into a
 * removed line rather than showing it, and the UI's `isRemovedInherited` is
 * the same rule on the page's side of the wire.
 */
function isRemovedFromAbove(item: ContextConnectionInspectItem): boolean {
  return item.entityType !== "agent" && item.membership === "from_project" && item.fromProject?.access === "none";
}

/**
 * What the project has and what there is, over every row before the filter and
 * the search, without the rows folded into removed lines (see
 * `ContextConnectionInspectTotals`).
 */
export function knowledgeTotals(items: readonly ContextConnectionInspectItem[]): ContextConnectionInspectTotals {
  const shown = items.filter((item) => !isRemovedFromAbove(item));
  return {
    linked: shown.filter((item) => knowledgeMembershipMatches(item, "linked")).length,
    all: shown.length,
  };
}

/**
 * Today's name order. On a project that gets rows from above, those rows
 * follow its own and its Global rows, nearest level first, and the
 * unconnected (Available) rows come after them all, so on the "All" filter
 * what the project uses stays together, as the mockup lists it. A project
 * with no rows from above keeps today's order exactly.
 */
export function sortKnowledgeItems(items: readonly ContextConnectionInspectItem[]): ContextConnectionInspectItem[] {
  const fromAbove = (item: ContextConnectionInspectItem): number | null =>
    item.entityType !== "agent" && item.membership === "from_project" ? (item.fromProject?.depth ?? 1) : null;
  const anyFromAbove = items.some((item) => fromAbove(item) !== null);
  const rank = (item: ContextConnectionInspectItem): number =>
    fromAbove(item) ?? (anyFromAbove && item.membership === "available" ? PROJECT_MAX_DEPTH : 0);
  return items.toSorted(
    (a, b) =>
      rank(a) - rank(b) || a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.id.localeCompare(b.id),
  );
}

/** Whether what the project gets from above already covers a requested link. */
export function inheritedCovers(
  from: ConnectionInheritedItem | undefined,
  wanted: ContextConnectionLinkPolicy,
): boolean {
  return from !== undefined && from.access !== "none" && knowledgeAccessCovers(from.access, wanted);
}

/** Validate an `inheritance_update` request at the boundary. */
export function parseInheritanceUpdate(input: ContextConnectionsInheritanceUpdateInput): {
  itemType: KnowledgeItemKind;
  itemId: string;
  passOn?: boolean;
  access?: "use" | "manage" | "none";
  searchMode?: "auto" | "named";
} {
  const itemType = asConnectionsError(() => parseKnowledgeItemType(input.itemType));
  const itemId = asConnectionsError(() => parseKnowledgeItemId(input.itemId));
  if (input.passOn !== undefined && typeof input.passOn !== "boolean") {
    throw new ContextConnectionsError("project_knowledge_setting_required", "passOn must be true or false.");
  }
  if (input.access !== undefined && input.access !== "use" && input.access !== "manage" && input.access !== "none") {
    throw new ContextConnectionsError("project_knowledge_setting_required", "access must be use, manage or none.");
  }
  if (input.searchMode !== undefined && input.searchMode !== "auto" && input.searchMode !== "named") {
    throw new ContextConnectionsError("project_knowledge_setting_required", "search_mode must be auto or named.");
  }
  if (input.passOn === undefined && input.access === undefined && input.searchMode === undefined) {
    throw new ContextConnectionsError(
      "project_knowledge_setting_required",
      "Give pass_on, inherited_access or search_mode.",
    );
  }
  return {
    itemType,
    itemId,
    ...(input.passOn !== undefined ? { passOn: input.passOn } : {}),
    ...(input.access !== undefined ? { access: input.access } : {}),
    ...(input.searchMode !== undefined ? { searchMode: input.searchMode } : {}),
  };
}

/** A project refusal becomes the service's coded error; anything else stays the fault it is. */
export function toConnectionsError(error: unknown): unknown {
  // The attach path's refusal (a memory id that names no space, one that follows its agent) keeps its code.
  if (error instanceof MemorySpaceRefusal) {
    return new ContextConnectionsError(error.code, error.message);
  }
  const answer = projectRefusalAnswer(error);
  return answer ? new ContextConnectionsError(answer.error, answer.message) : error;
}

function asConnectionsError<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    throw toConnectionsError(error);
  }
}
