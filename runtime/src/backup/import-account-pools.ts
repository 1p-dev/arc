// What a reviewed import of chosen items does to who pays, as facts for the
// review and the agent's confirm card to word before anything runs:
//
//   - a project the import creates takes the backup's allowed pools and default
//     pool by id. An id is made from a pool's name, so the pool that has it here
//     is this Arc's own and may hold other accounts; one that is not here pauses
//     the chats that would use it;
//   - a created project whose allowed pools could not be read when it was backed up
//     starts the same here, so no pool pays, its default pool included, except one
//     a person picks for a single chat;
//   - a chat whose project does not exist after the import lands in Default
//     Project (`apply-chats.ts`), since chats alone never create a project;
//   - an account or pool set on a single chat may not travel
//     (`portable-chat-runtime.ts`), and the backup does not say which had one.
//
// The facts sit in the plan, so its digest covers them: a pool renamed, removed
// or added since the review refuses the import only when it changes what the
// review said. A full restore brings the backup's own pools and has none.

import { isRoutingStoreAvailable } from "../agents/routing/pool-fence-seen.js";
import { DEFAULT_ACCOUNT_POOL_ID, listAccountPools } from "../agents/routing/pools-store.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import type { ImportAccountPools, ImportCreatedProjectPools, ImportDefaultProjectChats } from "./full-contracts.js";
import type { EntityDiff } from "./import-types.js";
import type { ManifestProject } from "./manifest.js";
import type { ImportPlan } from "./planner.js";

/** This Arc's pools by id, with their names; null while the pool store cannot be read, when none may be called missing. */
export function readPoolNames(): ReadonlyMap<string, string> | null {
  if (!isRoutingStoreAvailable()) {
    return null;
  }
  try {
    return new Map(listAccountPools().map((pool) => [pool.id, pool.name]));
  } catch {
    return null;
  }
}

/** The most chats a refusal names; the rest are counted. */
const MAX_CHATS_NAMED = 5;

/**
 * Chats the plan would add without knowing their project: the preview is from
 * before chats recorded one, or could not read the chat's file. A new preview
 * of the same staged files would say the same, so the words name what helps.
 */
export class ImportChatProjectUnknown extends Error {
  readonly code = "chat_project_unknown";
  /** The chats, as the `chat:<id>` keys a choice leaves out. */
  readonly chatKeys: readonly string[];
  constructor(chats: ReadonlyArray<{ key: string; name: string }>) {
    const names = chats
      .slice(0, MAX_CHATS_NAMED)
      .map((chat) => `“${chat.name.replace(/\s+/gu, " ").trim().slice(0, 80) || "unnamed"}”`);
    const more = chats.length - names.length;
    super(
      chats.length === 1
        ? `Arc can't tell which project the chat ${names[0]} belongs to. Leave that chat out, or add the backup again.`
        : `Arc can't tell which projects these chats belong to: ${names.join(", ")}${more > 0 ? ` and ${more} more` : ""}. Leave those chats out, or add the backup again.`,
    );
    this.name = "ImportChatProjectUnknown";
    this.chatKeys = chats.map((chat) => chat.key);
  }
}

/** Default Pool always exists, seeded or not. */
function poolNameHere(poolId: string, names: ReadonlyMap<string, string>): string | null {
  return names.get(poolId) ?? (poolId === DEFAULT_ACCOUNT_POOL_ID ? "Default Pool" : null);
}

/** One created project's pools, or null when there is nothing to say: no settings, or Default Pool alone on an Arc without other pools. */
function createdProjectPools(
  source: ManifestProject,
  name: string,
  names: ReadonlyMap<string, string>,
): ImportCreatedProjectPools | null {
  const allowed = [...new Set((source.allowedPools ?? []).map((id) => id.trim().toLowerCase()).filter(Boolean))];
  const mainId = source.defaultPoolId?.trim().toLowerCase() || allowed[0];
  if (!mainId) {
    return null;
  }
  const others = allowed.filter((id) => id !== mainId).map((id) => poolNameHere(id, names));
  const alsoAllows = others.filter((pool): pool is string => pool !== null);
  const alsoAllowsMissing = alsoAllows.length < others.length;
  const hasOtherPools = [...names.keys()].some((id) => id !== DEFAULT_ACCOUNT_POOL_ID);
  if (mainId === DEFAULT_ACCOUNT_POOL_ID && !hasOtherPools && !alsoAllowsMissing) {
    return null;
  }
  return {
    sourceProjectId: source.sourceId,
    name,
    mainPool: poolNameHere(mainId, names),
    alsoAllows,
    alsoAllowsMissing,
  };
}

/** The chats the plan adds whose project will not exist here, by the project the backup names; those it does not name last. */
function defaultProjectChats(params: {
  plan: Pick<ImportPlan, "entities" | "projects" | "projectIdMap">;
  projects: ReadonlyMap<string, ManifestProject>;
  liveProjectIds: ReadonlySet<string>;
  diff: readonly EntityDiff[];
}): ImportDefaultProjectChats[] {
  const { plan, projects, liveProjectIds } = params;
  const chatOf = new Map(params.diff.filter((item) => item.type === "chat").map((item) => [`chat:${item.id}`, item]));
  const created = new Set(plan.projects.filter((project) => project.create).map((project) => project.targetProjectId));
  const named = new Map<string, ImportDefaultProjectChats>();
  const unknown: Array<{ key: string; name: string }> = [];
  let unnamed = 0;
  for (const entity of plan.entities) {
    if (entity.type !== "chat" || entity.operation !== "create") {
      continue;
    }
    const chat = chatOf.get(entity.sourceKey);
    const sourceId = chat?.projectId;
    if (!sourceId && chat?.chatTitle !== undefined) {
      // The preview read the chat's file and it names no project: the applier puts it in Default Project.
      unnamed += 1;
      continue;
    }
    if (!sourceId) {
      unknown.push({ key: entity.sourceKey, name: chat?.name ?? entity.sourceId });
      continue;
    }
    const targetId = Object.hasOwn(plan.projectIdMap, sourceId) ? plan.projectIdMap[sourceId] : sourceId;
    if (targetId === DEFAULT_PROJECT_ID || liveProjectIds.has(targetId) || created.has(targetId)) {
      continue;
    }
    const source = projects.get(sourceId);
    if (!source) {
      unnamed += 1;
      continue;
    }
    const row = named.get(sourceId) ?? { sourceProjectId: sourceId, name: source.name, chats: 0 };
    named.set(sourceId, { ...row, chats: row.chats + 1 });
  }
  if (unknown.length > 0) {
    throw new ImportChatProjectUnknown(unknown);
  }
  return [...named.values(), ...(unnamed > 0 ? [{ sourceProjectId: null, name: null, chats: unnamed }] : [])];
}

/** The facts for a plan of chosen items; undefined when it changes nothing about who pays. */
export function importAccountPools(params: {
  plan: Pick<ImportPlan, "entities" | "projects" | "projectIdMap">;
  projects: readonly ManifestProject[];
  createNames: Readonly<Record<string, string>>;
  liveProjectIds: ReadonlySet<string>;
  diff: readonly EntityDiff[];
  /** This Arc's pools, null when they cannot be read; read from the store when absent. */
  poolNames?: ReadonlyMap<string, string> | null;
}): ImportAccountPools | undefined {
  const { plan, liveProjectIds, diff } = params;
  const projects = new Map(params.projects.map((project) => [project.sourceId, project]));
  const nameHere = (source: ManifestProject) => params.createNames[source.sourceId]?.trim() || source.name;
  const created = plan.projects
    .filter((project) => project.create)
    .flatMap((project) => projects.get(project.sourceProjectId) ?? []);
  const unreadableProjects = created.filter((source) => source.allowedPoolsUnreadable === true).map(nameHere);
  const withSettings = created
    .filter((source) => source.allowedPoolsUnreadable !== true)
    .filter((source) => Boolean(source.defaultPoolId?.trim()) || (source.allowedPools?.length ?? 0) > 0);
  const readNames = () => (params.poolNames === undefined ? readPoolNames() : params.poolNames);
  const names = withSettings.length === 0 ? new Map<string, string>() : readNames();
  const createdProjects = names
    ? withSettings.flatMap((source) => createdProjectPools(source, nameHere(source), names) ?? [])
    : [];
  const chats = defaultProjectChats({ plan, projects, liveProjectIds, diff });
  const addsChats = plan.entities.some((entity) => entity.type === "chat" && entity.operation === "create");
  const saysNothing = createdProjects.length + unreadableProjects.length + chats.length === 0;
  if (names && saysNothing && !addsChats) {
    return undefined;
  }
  return {
    poolsReadable: names !== null,
    createdProjects,
    unreadableProjects,
    defaultProjectChats: chats,
    canMatchProjects: [...liveProjectIds].some((projectId) => projectId !== DEFAULT_PROJECT_ID),
    addsChats,
  };
}
