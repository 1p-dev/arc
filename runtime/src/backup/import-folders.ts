// Where each item of a merge is written: worked out once, for the whole plan,
// before anything is. The review and the apply both read it from the plan, so
// no applier decides a folder of its own. Two rules hold over all items:
// nothing is written into the folder of anything here that is not replaced,
// whether it is kept, left out or not in the backup at all, and no item takes
// the folder of another one.

import { posix } from "node:path";
import { isSamePath, relativeWithin } from "../canon/paths.js";
import { getMemorySystem } from "../knowledge/memory-systems.js";
import { getOrchestrationDb } from "../player-one-db/orchestration-store.js";
import { resolveUserPath } from "../utils.js";
import { agentFolderHere, agentFoldersHere, readPlayerOneConfig } from "./agent-here.js";
import { assertUnder, portableWorkspacePath } from "./apply-fs.js";
import { memorySpaceTargetRoot } from "./apply-knowledge.js";
import { freeFlowDir } from "./flow-here.js";
import { holdsAnythingAt } from "./folder-here.js";
import type { FolderInUse } from "./folders-in-use.js";
import type { ItemsHere } from "./import-items-here.js";
import { splitFlowId } from "./pack.js";
import type { PlannedEntity } from "./planner.js";

export type PlacedFolder = {
  folder: string;
  /** A flow: its folder in the backup's workspace, and different flows here it is written over. */
  sourceFolder?: string;
  replaces?: string[];
};

type WorkspaceRow = { id: string; agentId: string | null; localPath: string };

/** What throws has no folder here, and the apply refuses it (`assertPlacedFolders`). */
function folderOrNone(find: () => string | undefined): string | undefined {
  try {
    return find();
  } catch {
    return undefined;
  }
}

const MOST_TRIES = 100;

/**
 * The wanted name, or the first numbered one that is not taken. None after a
 * hundred: a folder that cannot be read counts as taken, and a backup can name
 * one that never can (too long a name, a folder below a file).
 */
function firstNotTaken(wanted: string, isTaken: (candidate: string) => boolean): string | undefined {
  for (let next = 1; next <= MOST_TRIES; next += 1) {
    const candidate = next === 1 ? wanted : `${wanted}-${next}`;
    if (!isTaken(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

/** The folder of every item the plan writes or keeps, by its key. */
export function placeFolders(
  entities: readonly PlannedEntity[],
  found: ItemsHere,
  hereByKey: Readonly<Record<string, string>>,
): ReadonlyMap<string, PlacedFolder> {
  const placed = new Map<string, PlacedFolder>();
  const rows = getOrchestrationDb().prepare("SELECT id, agentId, localPath FROM workspaces").all() as WorkspaceRow[];
  const rowById = new Map(rows.map((row) => [row.id, row]));
  const planned = entities.filter((entity) => entity.operation !== "skip");
  const ofType = (type: PlannedEntity["type"]) => planned.filter((entity) => entity.type === type);
  const factsOf = (entity: PlannedEntity) => found.facts.get(entity.sourceKey) ?? {};
  const put = (entity: PlannedEntity, folder: string | undefined, more: Partial<PlacedFolder> = {}) => {
    if (folder) {
      placed.set(entity.sourceKey, { folder, ...more });
    }
  };
  const agentFolders = agentFoldersHere().map(({ folder }) => folder);
  /** The folder, or the first numbered one beside it that nothing here and nothing in the plan has, and that is empty. */
  const free = (folder: string) => {
    const taken = [
      ...rows.map((row) => row.localPath).filter(Boolean),
      ...agentFolders,
      ...[...placed.values()].map((p) => p.folder),
    ];
    return firstNotTaken(
      folder,
      (candidate) =>
        taken.some((other) => isSamePath(resolveUserPath(other), candidate)) || holdsAnythingAt(candidate, ""),
    );
  };

  const agents = ofType("agent");
  for (const entity of agents.filter(({ sourceKey }) => hereByKey[sourceKey])) {
    const folder = folderOrNone(() => {
      const config = readPlayerOneConfig();
      const list = (config.agents as { list?: Array<{ id?: unknown; workspace?: unknown }> } | undefined)?.list ?? [];
      const named = list.find((agent) => agent.id === entity.targetId)?.workspace;
      return agentFolderHere(config, entity.targetId, typeof named === "string" && named.trim() ? named : null);
    });
    put(entity, folder);
  }
  for (const entity of ofType("workspace")) {
    const here = rowById.get(entity.targetId)?.localPath;
    const { slug, name } = factsOf(entity);
    put(entity, here ? resolveUserPath(here) : free(portableWorkspacePath({ slug, name }, entity.targetId)));
  }
  for (const entity of agents.filter(({ sourceKey }) => !hereByKey[sourceKey])) {
    const own = rows.find((row) => row.agentId === entity.targetId && row.localPath);
    const item = ofType("workspace").find(({ sourceKey, targetId }) => {
      const owner = rowById.get(targetId)?.agentId;
      return found.facts.get(sourceKey)?.agentId === entity.sourceId && (!owner || owner === entity.targetId);
    });
    put(
      entity,
      (item && placed.get(item.sourceKey)?.folder) ??
        (own
          ? resolveUserPath(own.localPath)
          : free(portableWorkspacePath({ slug: entity.targetId }, entity.targetId))),
    );
  }

  const workspaceFolder = (id: string) => {
    const item = ofType("workspace").find(({ targetId }) => targetId === id);
    const row = rowById.get(id)?.localPath;
    return (item && placed.get(item.sourceKey)?.folder) ?? (row ? resolveUserPath(row) : undefined);
  };
  for (const entity of ofType("memorySystem")) {
    const { workspaceId, memoryRoot } = factsOf(entity);
    const root = workspaceId ? workspaceFolder(found.targetOf("workspace", workspaceId)) : undefined;
    const here = getMemorySystem(entity.targetId);
    // Checked for a link on the way also where it is here: its folder can have been swapped since.
    const target = here
      ? { root: here.workspace_path, path: relativeWithin(here.workspace_path, here.system_root) }
      : { root, path: memoryRoot };
    put(
      entity,
      folderOrNone(() => (target.root ? memorySpaceTargetRoot(target.root, target.path) : undefined)),
    );
  }

  // Flows that are here first: they stay where they are, and another one makes way.
  const flows = ofType("flow").map((entity) => ({ entity, flow: found.flows.get(entity.sourceKey) }));
  const known = new Set(flows.map(({ entity }) => entity.targetId));
  for (const { entity, flow } of flows.toSorted((a, b) => Number(!a.flow?.byName) - Number(!b.flow?.byName))) {
    const { workspaceId, flowName } = splitFlowId(entity.targetId);
    const root = workspaceFolder(workspaceId);
    const dir = factsOf(entity).flowDirRel?.split("\\").join("/");
    const sourceFolder = root && dir ? folderOrNone(() => assertUnder(root, dir)) : undefined;
    if (!root || !dir || !sourceFolder) {
      continue;
    }
    const others = flow?.inItsFolder ?? [];
    const taken =
      others.some((name) => known.has(`${workspaceId}::${name}`)) ||
      flows.some(({ entity: other }) => {
        const folder = placed.get(other.sourceKey)?.folder;
        return folder !== undefined && isSamePath(folder, sourceFolder);
      });
    const ownDir = () => firstNotTaken(freeFlowDir(dir, flowName), (candidate) => holdsAnythingAt(root, candidate));
    const target = flow?.otherDir ?? (!flow?.byName && taken ? ownDir() : dir);
    if (target === undefined) {
      continue;
    }
    const inPlace = target === dir;
    put(entity, assertUnder(root, target), {
      sourceFolder,
      ...(inPlace && !flow?.byName && others.length > 0 ? { replaces: others } : {}),
    });
  }
  return placed;
}

/**
 * The folders inside an item's own that its files leave alone: those of
 * everything here that the import does not replace, and where the backup has a
 * flow that is kept or goes to another folder here. "" is the item's whole
 * folder: a Memory Space that is not replaced can be all of a workspace.
 */
export function foldersLeftAlone(
  entity: PlannedEntity,
  entities: readonly PlannedEntity[],
  placed: ReadonlyMap<string, PlacedFolder>,
  inUse: (folder: string) => FolderInUse[],
): string[] {
  const own = placed.get(entity.sourceKey)?.folder;
  if (!own) {
    return [];
  }
  const holdsOthers = entity.type === "agent" || entity.type === "workspace";
  const replaced = new Set(
    entities
      .filter(({ operation }) => operation === "create" || operation === "overwrite")
      .map(({ type, targetId }) => `${type}:${targetId}`),
  );
  const stays = inUse(own)
    .filter(({ type, id, inside }) => {
      // An agent and its workspace have one folder, and so can two agents (`agentsStay`, `sharedWith`).
      const counts = inside !== "" || (holdsOthers && type === "memorySystem");
      return counts && !replaced.has(`${type}:${id}`);
    })
    .map(({ inside }) => inside);
  const inside = entities.flatMap((other) => {
    const place = placed.get(other.sourceKey);
    if (!holdsOthers || !place || (other.type !== "flow" && other.type !== "memorySystem")) {
      return [];
    }
    const kept = other.operation === "keep";
    const moved = place.sourceFolder !== undefined && !isSamePath(place.sourceFolder, place.folder);
    return [...(kept ? [place.folder] : []), ...(place.sourceFolder && (kept || moved) ? [place.sourceFolder] : [])];
  });
  const relative = [...stays, ...inside.flatMap((folder) => relativeWithin(own, folder) ?? [])];
  return [
    ...new Set(relative.map((path) => posix.normalize(path.split("\\").join("/")).replace(/^\.$/, ""))),
  ].toSorted();
}

const FOLDER_TYPES: ReadonlySet<string> = new Set(["agent", "workspace", "flow", "memorySystem"]);

/** Refuses a merge with an item whose folder the plan could not work out: its applier must not find one by itself. */
export function assertPlacedFolders(entities: readonly PlannedEntity[]): void {
  const isWritten = ({ operation }: PlannedEntity) => operation === "create" || operation === "overwrite";
  if (entities.some((entity) => (entity.type as string) === "instance" && isWritten(entity))) {
    return;
  }
  const without = entities.find((entity) => FOLDER_TYPES.has(entity.type) && isWritten(entity) && !entity.folder);
  if (without) {
    throw new Error(`the plan has no folder here for ${without.sourceKey}; nothing was imported`);
  }
}
