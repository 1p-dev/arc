// Split out of import.ts (chunk 21). Bodies verbatim by line range.
//
// The immutable plan an apply is driven from: what maps to what, which
// project each entity lands in, and which links follow.

import { readFileSync } from "node:fs";
import { ENGRAM_AGENT_ID } from "../agents/policy/system-agents.js";
import { instanceSpaceNames } from "../memory-space-registry/restore.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { getOrchestrationDb } from "../player-one-db/orchestration-store.js";
import { parseProjectSkillEntityId, projectSkillEntityId } from "../projects/skills-store.js";
import { DEFAULT_PROJECT_ID, getProject, getProjectLink, listProjects } from "../projects/store.js";
import { isStandaloneProjectWorkspaceId } from "../projects/workspace-scope.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { canonicalAgentTargets, isWritableAgentId } from "./agent-target-id.js";
import { getApplier, hasApplier, rewriteSessionKeyAgent } from "./apply.js";
import { bootDefaultKey } from "./census.js";
import { INSTANCE_ENTITY_ID, INSTANCE_ENTITY_TYPE } from "./full-contracts.js";
import { importAccountPools } from "./import-account-pools.js";
import { safeStagingPath } from "./import-archive.js";
import { itemsHere, NOTHING_HERE } from "./import-items-here.js";
import { otherIdWarnings } from "./import-other-ids.js";
import { placementWarnings, withPlacements } from "./import-placements.js";
import { importExtractDir, importStagingDir, readMasterManifest } from "./import-staging.js";
import type { EntityDiff, ImportResolution } from "./import-types.js";
import { discoverTargetFoldSources } from "./import-validate.js";
import { isMasterManifestV2, parseDepId, type ManifestEntity, type MasterManifestV2 } from "./manifest.js";
import { knownTargetAgentIdsForManifest } from "./orphan-agent-target.js";
import { isSoftOrphanAgentDep } from "./orphan-agent.js";
import { splitFlowId } from "./pack.js";
import { buildImportPlan, proposeProjectMappings, type ImportPlan } from "./planner.js";
import { getImport } from "./registry.js";
import { isOnboardingWelcomeKey } from "./welcome-chat.js";
import { assertWholeBackupChoices } from "./whole-backup-import.js";
export type { ImportPlan } from "./planner.js";

export function planImport(importId: string, resolution: ImportResolution): ImportPlan | null {
  const rec = getImport(importId);
  if (!rec) {
    throw new Error(`import not found: ${importId}`);
  }
  if (rec.status !== "previewed") {
    throw new Error(`import not previewed: ${rec.status}`);
  }
  const master = readMasterManifest(importStagingDir(importId));
  if (!master) {
    throw new Error("master manifest missing");
  }
  const diff = rec.diffJson ? (JSON.parse(rec.diffJson) as EntityDiff[]) : [];
  if (!isMasterManifestV2(master)) {
    assertWholeBackupChoices(resolution, diff, master.entities);
    return null;
  }
  const extractDir = importExtractDir(importId);
  return buildPlanForApply(master, diff, resolution, bootDefaultWorkspaceTargets(master, extractDir), extractDir);
}

function textOrNull(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

/**
 * The target's own Workspace for each boot-default Workspace the archive
 * carries (a built-in agent's own, the default and Memory Spaces homes), keyed
 * `workspace:<source id>`. Every instance boots with these under ids of its
 * own, so the source's is the target's by what it is, never a second row
 * beside it: the rule the fresh check reads (`bootDefaultKey`). A Workspace's
 * facts come from its metadata, which the preview extracted; one it cannot
 * read is left to the plan as it is, and so is a Project's default Workspace,
 * which the Project's own mapping decides (`automaticDefaultWorkspaceMap`).
 */
export function bootDefaultWorkspaceTargets(
  master: {
    entities: readonly ManifestEntity[];
    projects?: ReadonlyArray<{ defaultWorkspaceSourceId?: string | null }>;
  },
  extractDir: string,
): Record<string, string> {
  const projectDefaults = new Set((master.projects ?? []).map((project) => project.defaultWorkspaceSourceId));
  const rows = getOrchestrationDb()
    .prepare("SELECT id, slug, agentId, kind, description, isManual FROM workspaces ORDER BY createdAt ASC, id ASC")
    .all() as Array<{
    id: string;
    slug: string | null;
    agentId: string | null;
    kind: string | null;
    description: string | null;
    isManual: number | null;
  }>;
  const targetByKey = new Map<string, string>();
  for (const row of rows) {
    const key = bootDefaultKey("workspace", row.id, {
      slug: row.slug,
      agentId: row.agentId,
      kind: row.kind,
      description: row.description,
      isManual: Boolean(row.isManual),
    });
    // The earliest row is the one boot keeps when it finds two (`ensureAgentWorkspaces`).
    if (key && !targetByKey.has(key)) {
      targetByKey.set(key, row.id);
    }
  }
  const targets: Record<string, string> = {};
  for (const entity of master.entities) {
    if (entity.type !== "workspace" || typeof entity.path !== "string" || projectDefaults.has(entity.id)) {
      continue;
    }
    let metadata: Record<string, unknown>;
    try {
      metadata = JSON.parse(readFileSync(safeStagingPath(extractDir, entity.path), "utf-8")) as Record<string, unknown>;
    } catch {
      continue;
    }
    const key = bootDefaultKey("workspace", entity.id, {
      slug: textOrNull(metadata.slug),
      agentId: textOrNull(metadata.agentId),
      kind: textOrNull(metadata.kind),
      description: textOrNull(metadata.description),
      isManual: Boolean(metadata.isManual),
    });
    const target = key ? targetByKey.get(key) : undefined;
    if (target) {
      targets[`workspace:${entity.id}`] = target;
    }
  }
  return targets;
}

/**
 * This installation's own Default Project Home for the backup's, keyed
 * `workspace:<source id>`, when it has one an import may fill.
 */
export function defaultProjectHomeTargets(
  projects: MasterManifestV2["projects"],
  projectIdMap: Readonly<Record<string, string>>,
): Record<string, string> {
  const targets: Record<string, string> = {};
  for (const sourceProject of projects) {
    if (!sourceProject.isDefault || !sourceProject.defaultWorkspaceSourceId) {
      continue;
    }
    const targetProjectId = projectIdMap[sourceProject.sourceId];
    const targetWorkspaceId = targetProjectId ? getProject(targetProjectId)?.defaultWorkspaceId : null;
    const targetLink = targetWorkspaceId ? getProjectLink(targetProjectId, "workspace", targetWorkspaceId) : null;
    if (
      targetWorkspaceId &&
      getApplier("workspace").exists(targetWorkspaceId) &&
      isStandaloneProjectWorkspaceId(targetWorkspaceId) &&
      targetLink?.access === "manage"
    ) {
      targets[`workspace:${sourceProject.defaultWorkspaceSourceId}`] = targetWorkspaceId;
    }
  }
  return targets;
}

/** The key of the `instance` singleton in a selection or a plan. */
const INSTANCE_KEY = `${INSTANCE_ENTITY_TYPE}:${INSTANCE_ENTITY_ID}`;

/**
 * True when a plan restores the whole instance: the archive holds the
 * `instance` part and the resolution selects it (Import chosen items leaves
 * it out). Only a fresh instance takes one (fresh-check.ts), so everything the
 * target already holds is a built-in item it booted with.
 */
function restoresWholeInstance(master: MasterManifestV2, resolution: ImportResolution): boolean {
  return (
    master.entities.some((entity) => `${entity.type}:${entity.id}` === INSTANCE_KEY) &&
    (resolution.selectedEntityKeys === undefined || resolution.selectedEntityKeys.includes(INSTANCE_KEY))
  );
}

/**
 * True when an apply would stage the `instance` part: the plan applies it. A
 * manifest too old for a plan applies every entity it holds, so there the
 * archive holding the part is enough. Never read from the selection alone.
 */
export function planAppliesInstance(plan: ImportPlan | null, diff: readonly EntityDiff[]): boolean {
  if (!plan) {
    return diff.some((entity) => `${entity.type}:${entity.id}` === INSTANCE_KEY);
  }
  return plan.entities.some(
    (entity) => entity.sourceKey === INSTANCE_KEY && entity.operation !== "skip" && entity.operation !== "keep",
  );
}

/**
 * Engram's agent and its own Workspace on the target. Their appliers refuse
 * every write (apply-entities.ts), so they are the target's, kept whatever the
 * collision rule says, rather than a refusal that fails the whole import.
 */
function isEngramTarget(type: string, targetId: string): boolean {
  if (type === "agent") {
    return normalizeAgentId(targetId) === ENGRAM_AGENT_ID;
  }
  if (type !== "workspace") {
    return false;
  }
  const row = getOrchestrationDb().prepare("SELECT agentId FROM workspaces WHERE id = ?").get(targetId) as
    | { agentId: string | null }
    | undefined;
  return row?.agentId === ENGRAM_AGENT_ID;
}

/**
 * The archive as far as a plan and an apply may reach: the entities the
 * preview's diff holds. An entity the preview found it cannot restore (its
 * file missing, altered, too large or outside the backup:
 * `validateStagedExport`) is left out of the diff, so nothing plans or
 * applies it; to its dependants it is missing, as an item the backup never
 * held would be.
 */
export function restorableManifest<T extends { entities: ManifestEntity[] }>(
  master: T,
  diff: readonly EntityDiff[],
): T {
  const keys = new Set(diff.map((item) => `${item.type}:${item.id}`));
  return { ...master, entities: master.entities.filter((entity) => keys.has(`${entity.type}:${entity.id}`)) };
}

export function buildPlanForApply(
  archived: MasterManifestV2,
  diff: EntityDiff[],
  resolution: ImportResolution,
  bootDefaultTargets: Record<string, string> = {},
  /** The import's extraction folder, for what the items' own files say about where they belong here. */
  extractDir?: string,
): ImportPlan {
  const master = restorableManifest(archived, diff);
  const liveProjects = listProjects();
  const liveProjectById = new Map(liveProjects.map((project) => [project.id, project]));
  const sourceNameById = new Map(master.projects.map((project) => [project.sourceId, project.name]));
  const proposals = proposeProjectMappings(master.projects, liveProjects, DEFAULT_PROJECT_ID);
  const explicitProjectMap = resolution.projectIdMap ?? {};
  const explicitCreateNames = resolution.projectCreateNames ?? {};
  const projectIdMap: Record<string, string> = {};
  const matchedByNameProjectIds = new Set<string>();
  const ambiguousProjects = new Map<string, { sourceName: string; candidates: Array<{ id: string; name: string }> }>();
  for (const proposal of proposals) {
    const hasExplicitTarget = Object.hasOwn(explicitProjectMap, proposal.sourceProjectId);
    const hasExplicitCreateName =
      !hasExplicitTarget &&
      typeof explicitCreateNames[proposal.sourceProjectId] === "string" &&
      explicitCreateNames[proposal.sourceProjectId].trim().length > 0;
    if (hasExplicitTarget) {
      projectIdMap[proposal.sourceProjectId] = explicitProjectMap[proposal.sourceProjectId];
    } else if (proposal.status === "automatic" && proposal.targetProjectId) {
      projectIdMap[proposal.sourceProjectId] = proposal.targetProjectId;
    } else if (proposal.status === "create" && proposal.targetProjectId) {
      projectIdMap[proposal.sourceProjectId] = proposal.targetProjectId;
    } else if ((proposal.status === "suggested" || proposal.status === "ambiguous") && hasExplicitCreateName) {
      // Explicit `projectNames` asks for a new project under the chosen name instead of matching by name.
      projectIdMap[proposal.sourceProjectId] = proposal.sourceProjectId;
    } else if (proposal.status === "suggested" && proposal.targetProjectId) {
      projectIdMap[proposal.sourceProjectId] = proposal.targetProjectId;
      matchedByNameProjectIds.add(proposal.sourceProjectId);
    } else if (proposal.status === "ambiguous") {
      const candidates = (proposal.candidates ?? [])
        .map((id) => liveProjectById.get(id))
        .filter((project): project is NonNullable<typeof project> => Boolean(project))
        .map((project) => ({ id: project.id, name: project.name }));
      ambiguousProjects.set(proposal.sourceProjectId, {
        sourceName: sourceNameById.get(proposal.sourceProjectId) ?? proposal.sourceProjectId,
        candidates,
      });
    }
  }
  for (const [sourceProjectId, targetProjectId] of Object.entries(explicitProjectMap)) {
    if (!Object.hasOwn(projectIdMap, sourceProjectId)) {
      projectIdMap[sourceProjectId] = targetProjectId;
    }
  }

  const archiveKeys = new Set(master.entities.map((entity) => `${entity.type}:${entity.id}`));
  const rawArchivedKeys = new Set(archived.entities.map((entity) => `${entity.type}:${entity.id}`));
  const unrestorableKeys = new Set([...rawArchivedKeys].filter((key) => !archiveKeys.has(key)));
  const knownTargetAgentIds = knownTargetAgentIdsForManifest(
    master.entities,
    diff.flatMap((item) => item.missing ?? []),
  );
  const liveDependencyIdByKey: Record<string, string> = {};
  for (const [sourceKey, targetIdRaw] of Object.entries(resolution.entityIdMap ?? {})) {
    if (archiveKeys.has(sourceKey)) {
      continue;
    }
    const targetId = targetIdRaw.trim();
    if (!targetId) {
      continue;
    }
    const parsed = parseDepId(sourceKey);
    if (!parsed || !hasApplier(parsed.type) || !getApplier(parsed.type).exists(targetId)) {
      throw new Error(`mapped dependency does not exist: ${sourceKey} -> ${targetIdRaw}`);
    }
    liveDependencyIdByKey[sourceKey] = targetId;
  }

  const existingEntityIdByKey: Record<string, string> = {};
  const requestedTargetIdByKey: Record<string, string> = {};
  const automaticDefaultWorkspaceMap = defaultProjectHomeTargets(master.projects, projectIdMap);
  const preservedDefaultWorkspaceKeys = new Set(Object.keys(automaticDefaultWorkspaceMap));
  const wholeInstance = restoresWholeInstance(master, resolution);
  /**
   * Whether the target item a source item lands on is one of the target's
   * built-in items: a census boot default (`bootDefaultKey`), what the fresh
   * check lets a fresh instance hold. A Workspace is one when it lands on the
   * target's own boot default or on its Default Project Home.
   */
  const landsOnBuiltIn = (type: ManifestEntity["type"], key: string, targetId: string): boolean =>
    type === "workspace"
      ? bootDefaultTargets[key] === targetId || preservedDefaultWorkspaceKeys.has(key)
      : bootDefaultKey(type, targetId) !== null;
  const decidedMap: Record<string, string> = {
    ...canonicalAgentTargets(master.entities),
    // A boot default is the target's own unless the operator maps it elsewhere.
    ...bootDefaultTargets,
    ...resolution.entityIdMap,
    // The destination installation owns its Default Project Home. Archive
    // mappings must never redirect or overwrite that Workspace.
    ...automaticDefaultWorkspaceMap,
  };
  const builtInWorkspaceKeys = new Set(
    Object.keys(bootDefaultTargets).filter((key) => !resolution.entityIdMap?.[key]?.trim()),
  );
  // Only a fresh instance takes a full restore, and there the backup's items win.
  const found =
    extractDir && !wholeInstance
      ? itemsHere(master.entities, extractDir, decidedMap, builtInWorkspaceKeys)
      : NOTHING_HERE;
  const requestedMap: Record<string, string> = { ...found.targets, ...decidedMap };
  for (const entity of master.entities) {
    const key = `${entity.type}:${entity.id}`;
    let targetId = requestedMap[key]?.trim() || entity.id;
    if (entity.type === "projectSkill") {
      const source = parseProjectSkillEntityId(entity.id);
      const targetProjectId = projectIdMap[source.projectId];
      const mappedTarget = targetProjectId
        ? projectSkillEntityId({ ...source, projectId: targetProjectId })
        : entity.id;
      if (requestedMap[key]?.trim() && requestedMap[key].trim() !== mappedTarget) {
        throw new Error(`project skill target is derived from its project mapping: ${key}`);
      }
      targetId = mappedTarget;
    } else if (entity.type === "flow" && !requestedMap[key]) {
      const sourceFlow = splitFlowId(entity.id);
      const targetWorkspaceId = requestedMap[`workspace:${sourceFlow.workspaceId}`]?.trim() || sourceFlow.workspaceId;
      targetId = `${targetWorkspaceId}::${sourceFlow.flowName}`;
    } else if (entity.type === "chat" && !requestedMap[key]) {
      // A chat's identity carries its agent, so a chat restored onto a mapped
      // agent needs the matching key. Deriving it here rather than in the
      // applier keeps `entityIdMap` truthful, which is what the scheduled-task
      // applier reads to repoint a `session:` target.
      const sourceAgentId = entity.id.split(":")[1] ?? "";
      const targetAgentId = requestedMap[`agent:${sourceAgentId}`]?.trim() || sourceAgentId;
      targetId = rewriteSessionKeyAgent(entity.id, targetAgentId);
    }
    if (!targetId) {
      throw new Error(`target entity id is required: ${key}`);
    }
    if (
      targetId !== entity.id &&
      // A list goes only to the one of its name here, never to one a request names.
      !(entity.type === "contactList" && targetId === found.targets[key]) &&
      !["agent", "workspace", "job", "flow", "flowProvider", "scheduledTask", "projectSkill", "chat"].includes(
        entity.type,
      )
    ) {
      throw new Error(`copy/reference rewriting is not supported for ${key}`);
    }
    requestedTargetIdByKey[key] = targetId;
  }
  for (const entity of master.entities) {
    const key = `${entity.type}:${entity.id}`;
    const targetId = requestedTargetIdByKey[key];
    if (hasApplier(entity.type) && (getApplier(entity.type).exists(targetId) || found.here.has(key))) {
      existingEntityIdByKey[key] = targetId;
    } else if (resolution.entityIdMap?.[key]?.trim() && targetId !== entity.id) {
      throw new Error(`mapped target entity does not exist: ${key} -> ${targetId}`);
    }
  }
  const linkExisting = new Set(resolution.linkExistingToProjects ?? []);
  const resolutions = Object.fromEntries(
    master.entities.map((entity) => {
      const key = `${entity.type}:${entity.id}`;
      const targetId = requestedTargetIdByKey[key];
      if (preservedDefaultWorkspaceKeys.has(key)) {
        // Never redirected. A merge keeps it as it is here; a whole-instance
        // restore writes the backup's Home into it, in place, as it does every
        // other built-in item (below).
        return [
          key,
          {
            operation: wholeInstance ? ("overwrite" as const) : ("keep" as const),
            targetId,
            linkToProjects: false,
          },
        ];
      }
      // The agent applier refuses an id that is not canonical, which would fail
      // the whole import: that agent alone is left out.
      if (entity.type === "agent" && !isWritableAgentId(targetId)) {
        return [key, { operation: "skip" as const }];
      }
      const previewAction = diff.find((item) => `${item.type}:${item.id}` === key)?.action;
      const missing = diff.find((item) => `${item.type}:${item.id}` === key)?.missing ?? [];
      const hasUnresolvedDependency = missing.some(
        (dependency) =>
          !liveDependencyIdByKey[dependency] &&
          !isSoftOrphanAgentDep(dependency, {
            archivedKeys: rawArchivedKeys,
            knownTargetAgentIds,
            liveDependencyIdByKey,
          }),
      );
      if (previewAction === "missing_dep" && hasUnresolvedDependency && resolution.missingDeps === "skip") {
        return [key, { operation: "skip" as const }];
      }
      if (existingEntityIdByKey[key] && isEngramTarget(entity.type, targetId)) {
        return [key, { operation: "keep" as const, targetId, linkToProjects: false }];
      }
      if (existingEntityIdByKey[key] && !found.emptied.has(key)) {
        // On a full restore, a backup chat that would land on this Arc's live
        // onboarding welcome chat is kept whatever collision rule the page
        // sends (`defaultCollision: "overwrite"`): `apply-chats.ts` refuses to
        // overwrite a live chat, and the finished summary names it under
        // `collidingChats`.
        if (wholeInstance && entity.type === "chat" && isOnboardingWelcomeKey(targetId)) {
          return [key, { operation: "keep" as const, targetId, linkToProjects: false }];
        }
        // A whole-instance restore brings the backup's version of every
        // built-in item the target booted with, whatever the collision rule
        // says (ruled 2026-10-01): the review lists them first
        // (`wholeRestoreOverwrites`). Engram's stay the target's, above.
        const overwrite =
          resolution.perEntity[key] === "overwrite" || (wholeInstance && landsOnBuiltIn(entity.type, key, targetId));
        return [
          key,
          {
            operation: overwrite ? ("overwrite" as const) : ("keep" as const),
            targetId,
            linkToProjects: overwrite || linkExisting.has(key),
          },
        ];
      }
      return [key, { operation: "create" as const, targetId }];
    }),
  );
  const built = buildImportPlan({
    manifest: master,
    selectedEntityKeys: resolution.selectedEntityKeys,
    ...(resolution.exceptEntityKeys ? { exceptEntityKeys: resolution.exceptEntityKeys } : {}),
    ...(resolution.exceptChatKinds ? { exceptChatKinds: resolution.exceptChatKinds } : {}),
    projectIdMap,
    resolutions,
    existingEntityIdByKey,
    liveDependencyIdByKey,
    targetFoldSources: discoverTargetFoldSources(),
    liveProjectIds: new Set(liveProjects.map((project) => project.id)),
    instanceSpaceNames: instanceSpaceNames(getPlayerOneDb(), getOrchestrationDb()),
    ...(matchedByNameProjectIds.size > 0 ? { matchedByNameProjectIds } : {}),
    ...(ambiguousProjects.size > 0 ? { ambiguousProjects } : {}),
    ...(unrestorableKeys.size > 0 ? { unrestorableKeys } : {}),
    ...(knownTargetAgentIds.size > 0 ? { knownTargetAgentIds } : {}),
  });
  const placed = found === NOTHING_HERE ? built.entities : withPlacements(built.entities, found, existingEntityIdByKey);
  const plan: ImportPlan = {
    ...built,
    entities: placed,
    warnings: [
      ...built.warnings,
      ...otherIdWarnings({ plan: placed, diff, hereByKey: existingEntityIdByKey }),
      ...placementWarnings(placed, found, diff),
    ],
  };
  // Derive merge switch-off counts and scheduled-task delivery channels from
  // the previewed diff for every entity this plan brings, so
  // `planDigestOf(plan, resolution)` covers them.
  const diffByKey = new Map(diff.map((item) => [`${item.type}:${item.id}`, item]));
  let flowScheduleCount = 0;
  let activeJobCount = 0;
  const deliveryChannelCounts = new Map<string, number>();
  for (const entity of plan.entities) {
    if (entity.operation !== "create" && entity.operation !== "overwrite") {
      continue;
    }
    const item = diffByKey.get(entity.sourceKey);
    if (!item) {
      continue;
    }
    if (entity.type === "flow" && typeof item.flowScheduleCount === "number" && item.flowScheduleCount > 0) {
      flowScheduleCount += item.flowScheduleCount;
    }
    if (entity.type === "job" && item.activeJob === true) {
      activeJobCount += 1;
    }
    if (entity.type === "scheduledTask" && typeof item.deliveryChannel === "string" && item.deliveryChannel) {
      deliveryChannelCounts.set(item.deliveryChannel, (deliveryChannelCounts.get(item.deliveryChannel) ?? 0) + 1);
    }
  }
  const scheduledTaskDeliveryChannels =
    deliveryChannelCounts.size > 0
      ? Object.fromEntries([...deliveryChannelCounts.entries()].toSorted(([a], [b]) => a.localeCompare(b)))
      : undefined;
  const accountPools = wholeInstance
    ? undefined
    : importAccountPools({
        plan,
        projects: master.projects,
        createNames: explicitCreateNames,
        liveProjectIds: new Set(liveProjectById.keys()),
        diff,
      });
  return {
    ...plan,
    ...(accountPools ? { accountPools } : {}),
    ...(flowScheduleCount > 0 ? { flowScheduleCount } : {}),
    ...(activeJobCount > 0 ? { activeJobCount } : {}),
    ...(scheduledTaskDeliveryChannels ? { scheduledTaskDeliveryChannels } : {}),
  };
}

/**
 * The target items a whole-instance restore of this archive writes over, as
 * `<type>:<target id>`: its plan with no choice of the operator's, which
 * overwrites exactly the built-in items the target booted with, Engram's
 * excepted (`buildPlanForApply`). What the review lists before the operator
 * confirms, so the list is what the apply does.
 */
export function wholeRestoreOverwrites(master: MasterManifestV2, diff: EntityDiff[], extractDir: string): Set<string> {
  const plan = buildPlanForApply(
    master,
    diff,
    { perEntity: {}, missingDeps: "skip" },
    bootDefaultWorkspaceTargets(master, extractDir),
    extractDir,
  );
  return new Set(
    plan.entities
      .filter((entity) => entity.operation === "overwrite")
      .map((entity) => `${entity.type}:${entity.targetId}`),
  );
}
