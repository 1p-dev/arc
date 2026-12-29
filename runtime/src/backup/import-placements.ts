// How a planned item is written when what it belongs to is here already: a
// workspace without its agent, an agent into a workspace that is kept, a flow
// into the folder our flow of that name has. Marked in the plan, so its digest
// covers it and the appliers only follow, and said in its warnings where
// something else here is written over.

import { isSamePath } from "../canon/paths.js";
import { readAgentCardName } from "../flowdown/runtime/agent-card-names.js";
import { getMemorySystem } from "../knowledge/memory-systems.js";
import { foldersInUse } from "./folders-in-use.js";
import { foldersLeftAlone, type PlacedFolder, placeFolders } from "./import-folders.js";
import type { ItemsHere } from "./import-items-here.js";
import type { EntityDiff } from "./import-types.js";
import type { ImportWarning, PlannedEntity } from "./planner.js";

const isWritten = (entity: PlannedEntity | undefined): entity is PlannedEntity =>
  entity?.operation === "create" || entity?.operation === "overwrite";

/**
 * The flows and Memory Spaces of the backup that are here and that the import
 * leaves out. They hold their folders as if they were kept.
 */
function leftOutButHere(
  entities: readonly PlannedEntity[],
  found: ItemsHere,
  hereByKey: Readonly<Record<string, string>>,
): PlannedEntity[] {
  const planned = new Set(entities.filter(({ operation }) => operation !== "skip").map(({ sourceKey }) => sourceKey));
  return [...found.facts.keys()].flatMap((sourceKey): PlannedEntity[] => {
    const type = sourceKey.slice(0, sourceKey.indexOf(":"));
    const targetId = hereByKey[sourceKey];
    if ((type !== "flow" && type !== "memorySystem") || !targetId || planned.has(sourceKey)) {
      return [];
    }
    const sourceId = sourceKey.slice(type.length + 1);
    return [{ sourceKey, type, sourceId, targetId, operation: "keep", addedBy: "selection" }];
  });
}

/**
 * Which of an agent's files its pack writes: all of them when the backup's
 * workspace of it is written into the same folder. When it isn't, an agent that
 * is here gets only what defines it, unless the backup has no workspace item
 * for it: then nothing else brings its files. A new one gets, in a folder that
 * is in use here, only what is missing there, and so it does whatever is
 * written when another agent that stays works in that folder.
 */
function packedFilesRule(
  agent: PlannedEntity,
  found: ItemsHere,
  entities: readonly PlannedEntity[],
  placed: ReadonlyMap<string, PlacedFolder>,
  folderHere: { inUse: boolean; agentStays: boolean; emptied: boolean },
): PlannedEntity["workspaceFiles"] {
  if (agent.operation === "create" && folderHere.agentStays) {
    return "missing";
  }
  const folder = placed.get(agent.sourceKey)?.folder;
  const items = found.agentWorkspaces.get(agent.sourceKey)?.items ?? [];
  const isWrittenThere = entities.some((item) => {
    const other = items.includes(item.sourceKey) && isWritten(item) ? placed.get(item.sourceKey)?.folder : undefined;
    return folder !== undefined && other !== undefined && isSamePath(other, folder);
  });
  if (isWrittenThere) {
    return undefined;
  }
  if (agent.operation === "create") {
    return folderHere.inUse && !folderHere.emptied ? "missing" : undefined;
  }
  return items.length > 0 ? "definition" : undefined;
}

/** The plan's items, each marked with how it is written here. */
export function withPlacements(
  entities: readonly PlannedEntity[],
  found: ItemsHere,
  hereByKey: Readonly<Record<string, string>>,
): PlannedEntity[] {
  const all = [...entities, ...leftOutButHere(entities, found, hereByKey)];
  const placed = placeFolders(all, found, hereByKey);
  const inUse = foldersInUse();
  const written = new Set(entities.filter(isWritten).map(({ type, targetId }) => `${type}:${targetId}`));
  /** The Memory Space whose folder this is and that the import leaves as it is. */
  const memoryThatStays = (folder: string) =>
    inUse(folder).find(({ type, id, inside }) => {
      return type === "memorySystem" && inside === "" && !written.has(`${type}:${id}`);
    })?.id ??
    all.find((item) => {
      const place = item.type === "memorySystem" && item.operation === "keep" ? placed.get(item.sourceKey) : undefined;
      return place !== undefined && isSamePath(place.folder, folder);
    })?.targetId;
  /** An agent counts as coming into its emptied old folder only when placed there and not into a kept workspace. */
  const isEmptiedHere = (entity: PlannedEntity, folder: string | undefined): boolean => {
    if (!found.emptied.has(entity.sourceKey)) {
      return false;
    }
    if (entity.type !== "agent") {
      return true;
    }
    const ownFolder = found.agentWorkspaces.get(entity.sourceKey)?.ownFolder;
    if (!folder || !ownFolder || !isSamePath(folder, ownFolder)) {
      return false;
    }
    return !entities.some((other) => {
      if (other.type !== "workspace" || other.operation !== "keep") {
        return false;
      }
      const otherFolder = placed.get(other.sourceKey)?.folder;
      return otherFolder !== undefined && isSamePath(otherFolder, folder);
    });
  };
  return entities.map((entity) => {
    if (!isWritten(entity)) {
      return entity;
    }
    const { folder, replaces } = placed.get(entity.sourceKey) ?? {};
    const emptied = isEmptiedHere(entity, folder);
    const leaves = foldersLeftAlone(entity, all, placed, inUse);
    const sameFolder =
      entity.type === "agent" && folder
        ? inUse(folder).filter(({ inside, type }) => inside === "" && type !== "flow")
        : [];
    const othersThatStay = sameFolder.flatMap(({ type, id }) =>
      type === "agent" && !written.has(`agent:${id}`) ? [id] : [],
    );
    const use = { inUse: sameFolder.length > 0, agentStays: othersThatStay.length > 0, emptied };
    const workspaceFiles = entity.type === "agent" ? packedFilesRule(entity, found, entities, placed, use) : undefined;
    const sharedWith = workspaceFiles === "missing" || leaves.includes("") ? [] : othersThatStay;
    // One that is overwritten too brings its own files, and the review names the others then (`sharedWith`).
    const agentsHere =
      entity.type === "workspace" && folder
        ? inUse(folder).flatMap(({ type, id, inside }) => (type === "agent" && inside === "" ? [id] : []))
        : [];
    const agentsStay = agentsHere.some((id) => written.has(`agent:${id}`)) ? [] : agentsHere;
    const heldBy = folder && leaves.includes("") ? memoryThatStays(folder) : undefined;
    return {
      ...entity,
      ...(folder ? { folder } : {}),
      ...(leaves.length > 0 ? { leaves } : {}),
      ...(heldBy ? { heldBy } : {}),
      ...(replaces ? { replaces } : {}),
      ...(workspaceFiles ? { workspaceFiles } : {}),
      ...(emptied ? { onlyMissing: true as const } : {}),
      ...(sharedWith.length > 0 ? { sharedWith } : {}),
      ...(agentsStay.length > 0 ? { agentsStay } : {}),
      ...(entity.type === "agent" && hereByKey[entity.sourceKey] ? { agentHere: true as const } : {}),
      ...(entity.operation === "create" && found.ownerless.has(entity.sourceKey) ? { ownerless: true as const } : {}),
    };
  });
}

/**
 * Whether a new agent comes into a folder that is in use here, which nothing
 * else in the review says: where files there only get what is missing, or are
 * replaced with their workspace. When another agent stays in a workspace that
 * is overwritten, the warning on that workspace says what is written.
 */
function joinsFolderHere(
  agent: PlannedEntity,
  entities: readonly PlannedEntity[],
): "agent_joins_folder" | "agent_joins_replaced" | undefined {
  const { folder } = agent;
  if (agent.operation !== "create" || !folder) {
    return undefined;
  }
  const workspace = entities.find(
    (item) => item.type === "workspace" && isWritten(item) && item.folder && isSamePath(item.folder, folder),
  );
  if (agent.workspaceFiles === "missing") {
    return workspace ? undefined : "agent_joins_folder";
  }
  return workspace?.operation === "overwrite" ? "agent_joins_replaced" : undefined;
}

const agentNameHere = (id: string) => readAgentCardName(id)?.name ?? id;

/** What the marked plan writes over that the item's own name does not say, and a Memory Space that would fail the import. */
export function placementWarnings(
  entities: readonly PlannedEntity[],
  found: ItemsHere,
  diff: readonly EntityDiff[],
): ImportWarning[] {
  const names = new Map(diff.map((item) => [`${item.type}:${item.id}`, item.name]));
  return entities.flatMap((entity): ImportWarning[] => {
    const facts = { entityKey: entity.sourceKey, sourceName: names.get(entity.sourceKey) ?? entity.sourceId };
    if (entity.heldBy) {
      const memoryName = getMemorySystem(entity.heldBy)?.title ?? names.get(`memorySystem:${entity.heldBy}`);
      const code = entity.type === "agent" ? "agent_in_memory" : "workspace_is_memory";
      return [{ code, ...facts, memoryName: memoryName ?? entity.heldBy, blocking: false }];
    }
    if (entity.ownerless) {
      const agentId = found.targetOf("agent", found.facts.get(entity.sourceKey)?.agentId ?? "");
      return [{ code: "workspace_beside", ...facts, agentName: agentNameHere(agentId), blocking: false }];
    }
    if (entity.agentsStay) {
      return entity.agentsStay.map((id) => ({
        code: "agent_stays" as const,
        ...facts,
        agentName: agentNameHere(id),
        blocking: false,
      }));
    }
    if (entity.type === "agent") {
      const joins = joinsFolderHere(entity, entities);
      return [
        ...(entity.workspaceFiles === "definition"
          ? [{ code: "agent_files_replaced" as const, ...facts, blocking: false }]
          : []),
        ...(joins ? [{ code: joins, ...facts, blocking: false }] : []),
        ...(entity.sharedWith ?? []).map((id) => ({
          code: "agent_shares_folder" as const,
          ...facts,
          agentName: agentNameHere(id),
          blocking: false,
        })),
      ];
    }
    const otherMemory = isWritten(entity) ? found.otherMemories.get(entity.sourceKey) : undefined;
    if (otherMemory) {
      return [{ code: "agent_memory_taken", ...facts, ...otherMemory, blocking: true }];
    }
    const replacedFlows = entity.replaces ?? [];
    return replacedFlows.length > 0 ? [{ code: "flow_replaces_other", ...facts, replacedFlows, blocking: false }] : [];
  });
}
