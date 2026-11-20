import { createSubsystemLogger } from "../logging/subsystem.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { listProjectDescendantIds, readProjectName } from "./ancestry.js";
import {
  listInheritedKnowledge,
  projectLinkKnowledgeReader,
  type DirectKnowledgeReader,
  type KnowledgeItemType,
} from "./knowledge-inheritance.js";
import { setKnowledgeSetting } from "./knowledge-settings.js";
import { ProjectRefusal } from "./project-refusal.js";

/**
 * One project's change to how it passes an item on and how much of an
 * inherited item it takes (`context_connections.inheritance_update`,
 * private-repo/1p/plans/projects/sections/07-project-parents.md C7). The item reference has already
 * passed `knowledge-item-ref.ts` at the boundary; this decides whether the
 * project may make the change, writes it, and reports what it now gets.
 */

const log = createSubsystemLogger("projects");

export type KnowledgeInheritanceUpdateInput = {
  projectId: string;
  itemType: KnowledgeItemType;
  itemId: string;
  passOn?: boolean;
  /** `manage` means follow the level above; it is stored as no cap. */
  access?: "use" | "manage" | "none";
  /** `named`: keep it connected but search it only when a call names it; `auto`: search it automatically. */
  searchMode?: "auto" | "named";
  /**
   * The item is searched only when named until a project switches it (a
   * repository space, `memory-space-registry/repository-search.ts`), so
   * `auto` is stored outright rather than as no setting.
   */
  namedByDefault?: boolean;
};

export type KnowledgeInheritanceUpdateResult = {
  projectId: string;
  itemType: KnowledgeItemType;
  itemId: string;
  passOn: boolean;
  /** How this project's searches use the item: automatically, or only when a call names it. */
  searchMode: "auto" | "named";
  /** What the project gets from above after the change; null when nothing reaches it. */
  access: "use" | "manage" | "none" | null;
  /** The project and every project below it: their effective knowledge may have changed. */
  affectedProjectIds: string[];
};

/**
 * Why `manage` is refused below a `use` ceiling, naming the level that sets it
 * and the project asking, in the words of the Knowledge page's disabled option
 * (`ui/src/pages/projects/knowledge/inherited-row-options.ts`).
 */
function aboveCeilingSentence(input: KnowledgeInheritanceUpdateInput, ceilingProjectName: string): string {
  if (input.itemType === "source") {
    return "A Fold source can only be used as knowledge.";
  }
  const project = readProjectName(getPlayerOneDb(), input.projectId) ?? "this project";
  return input.itemType === "workspace"
    ? `${ceilingProjectName} only uses these files, so ${project} can't update them.`
    : `${ceilingProjectName} only uses this as knowledge, so ${project} can't update it.`;
}

function storedAccess(
  input: KnowledgeInheritanceUpdateInput,
  ceiling: "use" | "manage",
  ceilingProjectName: string,
): "use" | "none" | null | undefined {
  if (input.access === undefined) {
    return undefined;
  }
  if (input.access === "none") {
    return "none";
  }
  if (input.access === "manage") {
    if (ceiling !== "manage") {
      throw new ProjectRefusal(
        "project_knowledge_access_above_parent",
        aboveCeilingSentence(input, ceilingProjectName),
        { ceiling, ceilingProjectName },
      );
    }
    return null;
  }
  // At a `use` ceiling, `use` is all the level above allows, so it is the same
  // as following it and stores no row; that is also how "Show" brings back a
  // removed row there. A Fold source has no write level, so its ceiling is
  // always `use`. Only `use` below a `manage` ceiling is a real cap.
  return ceiling === "use" ? null : "use";
}

/** A Memory Space or Workspace every project reaches through a Global link. */
function globallyLinked(itemType: KnowledgeItemType, itemId: string): boolean {
  if (itemType === "source") {
    return false;
  }
  return Boolean(
    getPlayerOneDb()
      .prepare("SELECT 1 FROM global_links WHERE entity_type = ? AND entity_id = ?")
      .get(itemType, itemId),
  );
}

/** `named` is always stored; `auto` only where the item's default is named, and otherwise is no setting. */
function storedSearchMode(mode: "auto" | "named", namedByDefault: boolean | undefined): "auto" | "named" | null {
  if (mode === "named") {
    return "named";
  }
  return namedByDefault ? "auto" : null;
}

export function updateKnowledgeInheritance(
  input: KnowledgeInheritanceUpdateInput,
  readDirect?: DirectKnowledgeReader,
): KnowledgeInheritanceUpdateResult {
  if (input.passOn === undefined && input.access === undefined && input.searchMode === undefined) {
    throw new ProjectRefusal("project_knowledge_setting_required", "Give pass on, access or search mode.");
  }
  const reader = readDirect ?? (input.itemType === "source" ? undefined : projectLinkKnowledgeReader(input.itemType));
  if (!reader) {
    throw new Error("knowledge_source_reader_required");
  }
  const inherited = listInheritedKnowledge(input.projectId, input.itemType, reader).find(
    (item) => item.itemId === input.itemId,
  );
  // A search mode is set only on an item the project reaches, the rows
  // `context_connections` inspect gives one (Frank, 2026-11-20, from a live
  // check where a row the project had stopped getting from above showed no
  // mode and still took one): its own link, a Global link, or one from above
  // it still gets, or brings back in this same change.
  const reachedFromAbove =
    inherited !== undefined && (input.access !== undefined ? input.access : inherited.access) !== "none";
  if (
    input.searchMode !== undefined &&
    !reachedFromAbove &&
    !reader(input.projectId).has(input.itemId) &&
    !globallyLinked(input.itemType, input.itemId)
  ) {
    throw new ProjectRefusal(
      "project_knowledge_item_not_connected",
      inherited
        ? `This project stopped getting that item from ${inherited.fromProjectName}, so no search here reaches it: show it again first (Show on the Knowledge page, or inherited_access), then choose how it is searched.`
        : "This project doesn't reach that item: connect it first, then choose how it is searched.",
    );
  }
  if (input.passOn !== undefined && !inherited && !reader(input.projectId).has(input.itemId)) {
    throw new ProjectRefusal(
      "project_knowledge_item_not_connected",
      "This project neither connects that item nor gets it from a project above.",
    );
  }
  if (input.access !== undefined && !inherited) {
    throw new ProjectRefusal(
      "project_knowledge_item_not_inherited",
      "This project doesn't get that item from a project above.",
    );
  }
  const inheritedAccess = inherited ? storedAccess(input, inherited.ceiling, inherited.ceilingProjectName) : undefined;
  const stored = setKnowledgeSetting({
    projectId: input.projectId,
    itemType: input.itemType,
    itemId: input.itemId,
    ...(input.passOn !== undefined ? { passOn: input.passOn } : {}),
    ...(inheritedAccess !== undefined ? { inheritedAccess } : {}),
    ...(input.searchMode !== undefined ? { searchMode: storedSearchMode(input.searchMode, input.namedByDefault) } : {}),
  });
  log.info(
    `evt=project_knowledge_inheritance_update project=${input.projectId} item_type=${input.itemType} item=${input.itemId} pass_on=${stored.passOn} inherited_access=${stored.inheritedAccess ?? "follow"} search_mode=${stored.searchMode ?? "default"}`,
  );
  const after = listInheritedKnowledge(input.projectId, input.itemType, reader).find(
    (item) => item.itemId === input.itemId,
  );
  return {
    projectId: input.projectId,
    itemType: input.itemType,
    itemId: input.itemId,
    passOn: stored.passOn,
    // This project's own setting, or the item's default where it stores none.
    searchMode: stored.searchMode ?? (input.namedByDefault ? "named" : "auto"),
    access: after?.access ?? null,
    affectedProjectIds: [input.projectId, ...listProjectDescendantIds(input.projectId)],
  };
}
