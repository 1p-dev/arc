import { knowledgeAccessCovers } from "../projects/knowledge-inheritance-rule.js";
import { parseKnowledgeItemId, parseKnowledgeItemType } from "../projects/knowledge-item-ref.js";
import { projectRefusalAnswer } from "../projects/project-refusal.js";
import {
  ContextConnectionsError,
  type ContextConnectionFromProject,
  type ContextConnectionInspectItem,
  type ContextConnectionKnowledgeMembership,
  type ContextConnectionLinkPolicy,
  type ContextConnectionMembershipFilter,
  type ContextConnectionsInheritanceUpdateInput,
} from "./types.js";

/**
 * Knowledge a project gets from the projects above it, as the context
 * connections service shows and changes it (planning/projects/project-parents.md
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
};

export type ConnectionInheritanceUpdateResult = {
  projectId: string;
  itemType: KnowledgeItemKind;
  itemId: string;
  passOn: boolean;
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
 * Fold what reaches the project from above into a row. A Global row keeps its
 * `inherited` membership and never points at a parent: Global reaches every
 * project already. A direct row stays `direct` and carries `fromProject`, and
 * its project policy for the access preview is the higher of the two. A row
 * reached only from above is `from_project`, cannot be removed through
 * `bulk_update`, and stays listed when this project removed it.
 */
export function knowledgeRowState(state: LinkRowState, from: ConnectionInheritedItem | undefined): KnowledgeRowState {
  if (!from || state.global) {
    return state;
  }
  const { itemId: _itemId, ...fromProject } = from;
  if (state.linked) {
    return {
      ...state,
      projectLinkPolicy: from.access === "manage" ? "manage" : state.projectLinkPolicy,
      fromProject,
    };
  }
  const access = from.access === "none" ? null : from.access;
  return {
    ...state,
    linked: access !== null,
    membership: "from_project",
    mutable: false,
    linkPolicy: access ?? from.ceiling,
    projectLinkPolicy: access,
    fromProject,
  };
}

/**
 * The pass-on switch, only on a project that has sub-projects and only on a
 * row the project actually has: its own, or one it gets from above.
 */
export function passOnField(
  state: KnowledgeRowState,
  itemId: string,
  passOnOff: ReadonlySet<string> | null,
): { passOn?: boolean } {
  if (!passOnOff || state.global || !state.linked || state.membership === "available") {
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

/** Today's name order, with the rows reached only from above after them, nearest level first. */
export function knowledgeItemOrder(a: ContextConnectionInspectItem, b: ContextConnectionInspectItem): number {
  const depth = (item: ContextConnectionInspectItem): number =>
    item.entityType !== "agent" && item.membership === "from_project" ? (item.fromProject?.depth ?? 0) : 0;
  return (
    depth(a) - depth(b) || a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.id.localeCompare(b.id)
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
} {
  const itemType = asConnectionsError(() => parseKnowledgeItemType(input.itemType));
  const itemId = asConnectionsError(() => parseKnowledgeItemId(input.itemId));
  if (input.passOn !== undefined && typeof input.passOn !== "boolean") {
    throw new ContextConnectionsError("project_knowledge_setting_required", "passOn must be true or false.");
  }
  if (input.access !== undefined && input.access !== "use" && input.access !== "manage" && input.access !== "none") {
    throw new ContextConnectionsError("project_knowledge_setting_required", "access must be use, manage or none.");
  }
  if (input.passOn === undefined && input.access === undefined) {
    throw new ContextConnectionsError("project_knowledge_setting_required", "Give passOn, access, or both.");
  }
  return {
    itemType,
    itemId,
    ...(input.passOn !== undefined ? { passOn: input.passOn } : {}),
    ...(input.access !== undefined ? { access: input.access } : {}),
  };
}

/** A project refusal becomes the service's coded error; anything else stays the fault it is. */
export function toConnectionsError(error: unknown): unknown {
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
