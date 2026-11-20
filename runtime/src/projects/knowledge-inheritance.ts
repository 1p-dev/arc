import { getPlayerOneDb } from "../player-one-db/database.js";
import { listProjectAncestors } from "./ancestry.js";
import {
  passOnByDefault,
  resolveInheritance,
  type InheritedKnowledgeItem,
  type KnowledgeAccess,
  type KnowledgeItemType,
  type KnowledgeLevel,
} from "./knowledge-inheritance-rule.js";
import { readKnowledgeSettings, readProjectDefaultWorkspaceIds } from "./knowledge-settings.js";

export type {
  InheritedKnowledgeItem,
  KnowledgeAccess,
  KnowledgeItemType,
  KnowledgeSetting,
} from "./knowledge-inheritance-rule.js";

/**
 * The only module that computes inherited knowledge access
 * (private-repo/1p/plans/projects/sections/07-project-parents.md C3). It gathers the facts (the ancestor
 * chain from `ancestry.ts`, each level's direct items and the stored settings)
 * and hands them to the one rule in `knowledge-inheritance-rule.ts`.
 *
 * Nothing is cached: `context-sources/service.ts` forbids caching project and
 * ACL facts, so a move or a setting takes effect on the next call. A project
 * with no parent costs one read of its parent pointer and nothing else.
 *
 * Inherited items are never written into the child's rows (`project_links`,
 * `project_fold_sources`); they exist only as the answer of this module.
 */

/** A level's own connections to one kind of item. */
export type DirectKnowledgeReader = (projectId: string) => ReadonlyMap<string, KnowledgeAccess>;

/**
 * The default reader for Memory Spaces and Workspaces: the project's own
 * `project_links` rows. Fold sources live in `context-sources/`, which supplies
 * its own reader, so `projects/` never imports it.
 */
export function projectLinkKnowledgeReader(itemType: "memory" | "workspace"): DirectKnowledgeReader {
  return (projectId) => {
    const rows = getPlayerOneDb()
      .prepare("SELECT entity_id, access FROM project_links WHERE project_id = ? AND entity_type = ?")
      .all(projectId, itemType) as Array<{ entity_id: string; access: string }>;
    return new Map(rows.map((row) => [row.entity_id, row.access === "manage" ? "manage" : "use"] as const));
  };
}

function readerFor(itemType: KnowledgeItemType, readDirect: DirectKnowledgeReader | undefined): DirectKnowledgeReader {
  if (readDirect) {
    return readDirect;
  }
  if (itemType === "source") {
    // A broken invariant, not an input error: every source caller passes the
    // context-sources reader.
    throw new Error("knowledge_source_reader_required");
  }
  return projectLinkKnowledgeReader(itemType);
}

/**
 * Every item that reaches the project from above, including those it removed
 * (`access: "none"`), nearest level first. For the Knowledge page and for
 * `inheritance_update`'s checks.
 */
export function listInheritedKnowledge(
  projectId: string,
  itemType: KnowledgeItemType,
  readDirect?: DirectKnowledgeReader,
): InheritedKnowledgeItem[] {
  const ancestors = listProjectAncestors(projectId);
  if (ancestors.length === 0) {
    return [];
  }
  const reader = readerFor(itemType, readDirect);
  const chain = ancestors.toReversed();
  const db = getPlayerOneDb();
  const projectIds = [...chain.map((level) => level.id), projectId];
  const settings = readKnowledgeSettings(db, projectIds, itemType);
  const defaultWorkspaceIds = readProjectDefaultWorkspaceIds(db, projectIds);
  const levels: KnowledgeLevel[] = chain.map((level) => ({
    projectId: level.id,
    projectName: level.name,
    direct: reader(level.id),
    settings: settings.get(level.id) ?? new Map(),
    defaultWorkspaceId: defaultWorkspaceIds.get(level.id) ?? null,
  }));
  // The target's own connections never feed its inherited access, and its
  // name is never reported: provenance always names a level above.
  levels.push({
    projectId,
    projectName: "",
    direct: new Map(),
    settings: settings.get(projectId) ?? new Map(),
    defaultWorkspaceId: defaultWorkspaceIds.get(projectId) ?? null,
  });
  return [...resolveInheritance(levels, itemType).values()].toSorted(
    (left, right) => left.depth - right.depth || left.itemId.localeCompare(right.itemId),
  );
}

/** Only the items the project actually gets from above, keyed by item id. For resolvers. */
export function resolveInheritedAccess(
  projectId: string,
  itemType: KnowledgeItemType,
  readDirect?: DirectKnowledgeReader,
): Map<string, InheritedKnowledgeItem> {
  return new Map(
    listInheritedKnowledge(projectId, itemType, readDirect)
      .filter((item) => item.access !== "none")
      .map((item) => [item.itemId, item]),
  );
}

/**
 * The items whose pass-on switch is off at this project: those it stored off,
 * and its own default Workspace unless it stored that on.
 */
/**
 * The items this project searches only when a call names them. The rule:
 *
 * - named on this project or any level above holds, whatever a lower level stores;
 * - else automatic said outright (`auto`) on this project or a level above holds;
 * - else the item's default: only when named for the items in `namedByDefault`
 *   (repository spaces, which the caller reads from the registry,
 *   `memory-space-registry/repository-search.ts`), automatic for every other,
 *   which is every connection made before the setting existed.
 *
 * So the default needs no row on any project, and a project made after an item
 * was attached takes it as every other does. Only the search and the views of
 * it read this; access and saves never do.
 */
export function readNamedOnlyItemIds(
  projectId: string,
  itemType: KnowledgeItemType,
  namedByDefault: ReadonlySet<string> = new Set(),
): Set<string> {
  const db = getPlayerOneDb();
  const levels = [projectId, ...listProjectAncestors(projectId).map((level) => level.id)];
  const settings = readKnowledgeSettings(db, levels, itemType);
  const named = new Set<string>();
  const automatic = new Set<string>();
  for (const level of levels) {
    for (const [itemId, setting] of settings.get(level) ?? []) {
      if (setting.searchMode === "named") {
        named.add(itemId);
      } else if (setting.searchMode === "auto") {
        automatic.add(itemId);
      }
    }
  }
  for (const itemId of namedByDefault) {
    if (!automatic.has(itemId)) {
      named.add(itemId);
    }
  }
  return named;
}

/** The project above that sets an item to be searched only when named. */
export type NamedAbove = { itemId: string; projectId: string; projectName: string };

/**
 * The items a level above this project sets to be searched only when named,
 * each with the nearest such level. This project's own setting cannot make
 * them automatic, since named from any level above holds (`readNamedOnlyItemIds`),
 * so the Knowledge page names that project where it would offer automatic.
 */
export function readNamedAboveItems(projectId: string, itemType: KnowledgeItemType): NamedAbove[] {
  const ancestors = listProjectAncestors(projectId);
  if (ancestors.length === 0) {
    return [];
  }
  const settings = readKnowledgeSettings(
    getPlayerOneDb(),
    ancestors.map((level) => level.id),
    itemType,
  );
  const found = new Map<string, NamedAbove>();
  for (const level of ancestors) {
    for (const [itemId, setting] of settings.get(level.id) ?? []) {
      if (!found.has(itemId) && setting.searchMode === "named") {
        found.set(itemId, { itemId, projectId: level.id, projectName: level.name });
      }
    }
  }
  return [...found.values()];
}

export function readPassOnOffItemIds(projectId: string, itemType: KnowledgeItemType): Set<string> {
  const db = getPlayerOneDb();
  const settings = readKnowledgeSettings(db, [projectId], itemType).get(projectId);
  const defaultWorkspaceId = readProjectDefaultWorkspaceIds(db, [projectId]).get(projectId) ?? null;
  const itemIds = new Set([...(settings?.keys() ?? []), ...(defaultWorkspaceId === null ? [] : [defaultWorkspaceId])]);
  return new Set(
    [...itemIds].filter(
      (itemId) => !(settings?.get(itemId)?.passOn ?? passOnByDefault(itemType, itemId, defaultWorkspaceId)),
    ),
  );
}
