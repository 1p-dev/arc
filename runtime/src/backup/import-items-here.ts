// Which item here each item of a backup is, when its id alone does not say.
// Two installations give the same thing different ids: a contact list of one
// name, a flow provider of one name in one workspace, an agent's own workspace.
// Written beside or over the one here, the backup's replaced it even with
// "Keep what's here". The preview, the plan and so the apply all ask this
// module, so an item shown as already here is one Keep leaves alone.

import { readFileSync } from "node:fs";
import { ENGRAM_AGENT_ID } from "../agents/policy/system-agents.js";
import { isSamePath } from "../canon/paths.js";
import { readAgentCardName } from "../flowdown/runtime/agent-card-names.js";
import { CONNECTIONS_LIST_ID, getContactList, getContactListByName } from "../flowdown/runtime/contacts.js";
import { MAIN_CONTACT_LIST_ID } from "../flowdown/runtime/types.js";
import { makeProviderId } from "../flowdown/store/provider-manifest.js";
import { getPrimaryAgentMemorySystem } from "../knowledge/memory-systems.js";
import { getOrchestrationDb, sqlParams } from "../player-one-db/orchestration-store.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { resolveUserPath } from "../utils.js";
import { agentFoldersHere, agentHereCheck } from "./agent-here.js";
import { isWritableAgentId } from "./agent-target-id.js";
import { type FlowHere, flowHereCheck } from "./flow-here.js";
import { holdsAnythingAt, isGoneOrEmpty } from "./folder-here.js";
import { safeStagingPath } from "./import-archive.js";
import type { ManifestEntity } from "./manifest.js";
import { ownWorkspaceHere } from "./own-workspace.js";
import { splitFlowId } from "./pack.js";

/** What an item's own file says about where it belongs. */
export type ItemFacts = {
  name?: string;
  slug?: string;
  workspaceId?: string;
  agentId?: string;
  flowDirRel?: string;
  memoryRoot?: string;
  /** The agent whose own Memory Space it is. */
  memoryOwner?: string;
};

export type ItemsHere = {
  /** What each item's own file says, by its key; what a plan needs to place it (`import-folders.ts`). */
  facts: ReadonlyMap<string, ItemFacts>;
  /** The id here of an item of the backup. */
  targetOf: (type: ManifestEntity["type"], id: string) => string;
  /** The id here of each item that has another one here, by its key in the backup. */
  targets: Record<string, string>;
  /** Items that are here although their applier does not find them. */
  here: ReadonlySet<string>;
  /**
   * Workspaces of an agent that is here, which none of its own here matches.
   * They come in without the agent: as the agent's, one would become the
   * workspace of an agent that works elsewhere, or its files would go over the
   * ones the agent has there.
   */
  ownerless: ReadonlySet<string>;
  /**
   * Agents that are not here, and their workspaces, for whom an entry is left
   * whose folder is gone or empty: they come in whole, into that folder.
   */
  emptied: ReadonlySet<string>;
  /** Per agent of the backup, its own workspace here (with its resolved folder) and the backup's workspaces of it, by their keys. */
  agentWorkspaces: ReadonlyMap<string, { own?: string; ownFolder?: string; items: string[] }>;
  /** Per Memory Space that is an agent's own, that agent and the one it has here already: it can have only one. */
  otherMemories: ReadonlyMap<string, { agentName: string; memoryName: string }>;
  /** Per flow whose workspace is here, the folder the backup's uses and what is there. */
  flows: ReadonlyMap<string, FlowHere & { workspaceId: string; dir?: string }>;
};

export const NOTHING_HERE: ItemsHere = {
  facts: new Map(),
  targetOf: (_type, id) => id,
  targets: {},
  here: new Set(),
  ownerless: new Set(),
  emptied: new Set(),
  agentWorkspaces: new Map(),
  otherMemories: new Map(),
  flows: new Map(),
};

/** Lists every instance has under an id of its own; another list is never one of them by name. */
export const BUILT_IN_LISTS: ReadonlySet<string> = new Set([MAIN_CONTACT_LIST_ID, CONNECTIONS_LIST_ID]);

/** The items whose own file says where they belong. */
const READ_TYPES: ReadonlySet<string> = new Set(["workspace", "memorySystem", "contactList", "flowProvider", "flow"]);

function text(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

/** From the item's primary file, which the preview extracted; empty when it cannot be read. */
function factsOf(entity: ManifestEntity, extractDir: string): ItemFacts {
  let row: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(readFileSync(safeStagingPath(extractDir, entity.path), "utf-8"));
    row = (entity.type === "contactList" ? (parsed as { list?: unknown }).list : parsed) as Record<string, unknown>;
    if (!row || typeof row !== "object") {
      return {};
    }
  } catch {
    return {};
  }
  return {
    name: text(row.name),
    slug: text(row.slug),
    workspaceId: text(row.workspaceId),
    agentId: text(row.agentId),
    flowDirRel: text(row.flowDirRel),
    // "" for a Memory Space whose folder is its workspace.
    memoryOwner: row.spaceKind === "agent" ? text(row.ownerAgentId) : undefined,
    memoryRoot: typeof row.rootRelativeToWorkspace === "string" ? row.rootRelativeToWorkspace : undefined,
  };
}

function workspaceFolder(id: string): string | undefined {
  const row = getOrchestrationDb()
    .prepare("SELECT localPath FROM workspaces WHERE id = ?")
    .get(...sqlParams(id)) as { localPath: string } | undefined;
  return row?.localPath;
}

/**
 * The provider's id here. A workspace has one provider of a name, so the one
 * here of that name is it. A new one keeps the backup's id, which a flow may
 * name, unless a provider of another workspace here has it.
 */
function flowProviderTarget(id: string, workspaceId: string, name: string): string {
  const db = getOrchestrationDb();
  const sameName = db
    .prepare("SELECT id FROM flow_providers WHERE workspaceId = ? AND name = ?")
    .get(...sqlParams(workspaceId, name)) as { id: string } | undefined;
  if (sameName) {
    return sameName.id;
  }
  const sameId = db.prepare("SELECT workspaceId FROM flow_providers WHERE id = ?").get(...sqlParams(id)) as
    | { workspaceId: string }
    | undefined;
  return sameId && sameId.workspaceId !== workspaceId ? makeProviderId(workspaceId, name) : id;
}

/**
 * Read before anything is written: the answers are about what is here now.
 * `requested` holds the ids already decided, by key: the built-in items' own,
 * and what the operator chose, which this never changes. `builtInWorkspaceKeys`
 * names workspace keys in `requested` that came only from built-in defaults
 * rather than an explicit operator mapping.
 */
export function itemsHere(
  entities: readonly ManifestEntity[],
  extractDir: string,
  requested: Readonly<Record<string, string>>,
  builtInWorkspaceKeys?: ReadonlySet<string>,
): ItemsHere {
  const targets: Record<string, string> = {};
  const here = new Set<string>();
  const ownerless = new Set<string>();
  const emptied = new Set<string>();
  const agentWorkspaces = new Map<string, { own?: string; ownFolder?: string; items: string[] }>();
  const otherMemories = new Map<string, { agentName: string; memoryName: string }>();
  const flows = new Map<string, FlowHere & { workspaceId: string; dir?: string }>();
  const facts = new Map(
    entities
      .filter(({ type }) => READ_TYPES.has(type))
      .map((entity) => [`${entity.type}:${entity.id}`, factsOf(entity, extractDir)] as const),
  );
  const ofType = (type: ManifestEntity["type"]) =>
    entities
      .filter((entity) => entity.type === type)
      .map((entity) => ({
        id: entity.id,
        key: `${type}:${entity.id}`,
        facts: facts.get(`${type}:${entity.id}`) ?? {},
      }));
  const targetOf = (type: ManifestEntity["type"], id: string) =>
    requested[`${type}:${id}`]?.trim() || targets[`${type}:${id}`] || id;

  const isAgentHere = agentHereCheck();
  // Its applier finds an agent by its registration alone. One whose
  // registration is damaged, or main while no agent is registered, works here
  // all the same.
  for (const { id, key } of ofType("agent")) {
    const target = targetOf("agent", id);
    // An id this instance never writes is left out by the plan, not here.
    if (isWritableAgentId(target) && isAgentHere(target)) {
      here.add(key);
    }
  }

  const workspaces = ofType("workspace");
  // An item here is one of the backup's at most, so two never land on it.
  const takenWorkspaces = new Set(workspaces.map(({ id }) => targetOf("workspace", id)));
  for (const { id, key, facts } of workspaces) {
    if (requested[key]?.trim() || !facts.agentId || workspaceFolder(id) !== undefined) {
      continue;
    }
    const agentId = normalizeAgentId(targetOf("agent", facts.agentId));
    if (agentId === ENGRAM_AGENT_ID) {
      continue;
    }
    // Also the one an agent that is gone left behind: beside it, the backup's
    // would be a second one of the agent, and the next start drops one of two.
    const own = ownWorkspaceHere(agentId);
    if (own && !takenWorkspaces.has(own)) {
      targets[key] = own;
      takenWorkspaces.add(own);
    } else if (isAgentHere(agentId)) {
      ownerless.add(key);
    }
  }

  const isLeftEmpty = (agentId: string, own: string | undefined) => {
    const left = own && agentId !== ENGRAM_AGENT_ID && !isAgentHere(agentId) ? workspaceFolder(own) : undefined;
    const folder = left ? resolveUserPath(left) : undefined;
    return (
      folder !== undefined &&
      isGoneOrEmpty(folder) &&
      !agentFoldersHere().some((other) => isSamePath(resolveUserPath(other.folder), folder))
    );
  };
  for (const { id, key, facts } of workspaces) {
    const agentId = facts.agentId ? normalizeAgentId(targetOf("agent", facts.agentId)) : undefined;
    const own = agentId ? ownWorkspaceHere(agentId) : undefined;
    if (
      agentId &&
      (!requested[key]?.trim() || builtInWorkspaceKeys?.has(key)) &&
      own === targetOf("workspace", id) &&
      isLeftEmpty(agentId, own)
    ) {
      emptied.add(key);
    }
  }

  for (const { id, key } of ofType("agent")) {
    const target = targetOf("agent", id);
    const own = ownWorkspaceHere(target);
    const ownLeft = own ? workspaceFolder(own) : undefined;
    const ownFolder = ownLeft ? resolveUserPath(ownLeft) : undefined;
    if (isWritableAgentId(target) && isLeftEmpty(target, own)) {
      emptied.add(key);
    }
    agentWorkspaces.set(key, {
      ...(own ? { own } : {}),
      ...(ownFolder ? { ownFolder } : {}),
      items: workspaces.filter(({ facts }) => facts.agentId === id).map((workspace) => workspace.key),
    });
  }

  // A Memory Space follows its workspace. Files at its place in the agent's
  // workspace here are the agent's, registered as a Memory Space or not.
  const ownedByAgents = new Set(workspaces.flatMap(({ id, facts }) => (facts.agentId ? [id] : [])));
  for (const { id, key, facts } of ofType("memorySystem")) {
    const memory = facts.memoryOwner ? getPrimaryAgentMemorySystem(facts.memoryOwner) : null;
    if (facts.memoryOwner && memory && memory.slug !== id) {
      otherMemories.set(key, {
        agentName: readAgentCardName(facts.memoryOwner)?.name ?? facts.memoryOwner,
        memoryName: memory.title ?? memory.slug,
      });
    }
    const source = facts.workspaceId;
    const own = source && ownedByAgents.has(source) ? targetOf("workspace", source) : source;
    const root = own && own !== source ? workspaceFolder(own) : undefined;
    if (root && facts.memoryRoot !== undefined && holdsAnythingAt(root, facts.memoryRoot)) {
      here.add(key);
    }
  }

  const lists = ofType("contactList");
  const takenLists = new Set(lists.map(({ id }) => id));
  for (const { id, key, facts } of lists) {
    if (!facts.name || BUILT_IN_LISTS.has(id) || getContactList(id) !== null) {
      continue;
    }
    const match = getContactListByName(facts.name)?.id;
    if (match && !BUILT_IN_LISTS.has(match) && !takenLists.has(match)) {
      targets[key] = match;
      takenLists.add(match);
    }
  }

  // What is in a workspace goes where the workspace went.
  for (const { id, key, facts } of ofType("flowProvider")) {
    if (requested[key]?.trim() || !facts.workspaceId || !facts.name) {
      continue;
    }
    const target = flowProviderTarget(id, targetOf("workspace", facts.workspaceId), facts.name);
    if (target !== id) {
      targets[key] = target;
    }
  }
  const flowHere = flowHereCheck();
  for (const { id, key, facts } of ofType("flow")) {
    const source = splitFlowId(id);
    const target = requested[key]?.trim() || `${targetOf("workspace", source.workspaceId)}::${source.flowName}`;
    if (target !== id) {
      targets[key] = target;
    }
    const { workspaceId, flowName } = splitFlowId(target);
    const root = workspaceFolder(workspaceId);
    if (!root) {
      continue;
    }
    const flow = flowHere({ root, flowName, flowDirRel: facts.flowDirRel });
    flows.set(key, { ...flow, workspaceId, ...(facts.flowDirRel ? { dir: facts.flowDirRel } : {}) });
    if (flow.here) {
      here.add(key);
    }
  }
  return { facts, targetOf, targets, here, ownerless, emptied, agentWorkspaces, otherMemories, flows };
}
