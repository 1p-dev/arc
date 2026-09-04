// Split out of import.ts (chunk 21). Bodies verbatim by line range.
//
// The immutable plan an apply is driven from: what maps to what, which
// project each entity lands in, and which links follow.

import { parseProjectSkillEntityId, projectSkillEntityId } from "../projects/skills-store.js";
import { DEFAULT_PROJECT_ID, getProject, getProjectLink, listProjects } from "../projects/store.js";
import { isStandaloneProjectWorkspaceId } from "../projects/workspace-scope.js";
import { getApplier, hasApplier, rewriteSessionKeyAgent } from "./apply.js";
import { readMasterManifest } from "./import-archive.js";
import { importStagingDir } from "./import-staging.js";
import type { EntityDiff, ImportResolution } from "./import-types.js";
import { discoverTargetFoldSources } from "./import-validate.js";
import { isMasterManifestV2, parseDepId, type MasterManifestV2 } from "./manifest.js";
import { splitFlowId } from "./pack.js";
import { buildImportPlan, proposeProjectMappings, type ImportPlan } from "./planner.js";
import { getImport } from "./registry.js";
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
  if (!isMasterManifestV2(master)) {
    return null;
  }
  const diff = rec.diffJson ? (JSON.parse(rec.diffJson) as EntityDiff[]) : [];
  return buildPlanForApply(master, diff, resolution);
}

export function buildPlanForApply(
  master: MasterManifestV2,
  diff: EntityDiff[],
  resolution: ImportResolution,
): ImportPlan {
  const proposals = proposeProjectMappings(master.projects, listProjects(), DEFAULT_PROJECT_ID);
  const projectIdMap: Record<string, string> = {};
  for (const proposal of proposals) {
    if ((proposal.status === "automatic" || proposal.status === "create") && proposal.targetProjectId) {
      projectIdMap[proposal.sourceProjectId] = proposal.targetProjectId;
    }
  }
  Object.assign(projectIdMap, resolution.projectIdMap ?? {});

  const archiveKeys = new Set(master.entities.map((entity) => `${entity.type}:${entity.id}`));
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
  const automaticDefaultWorkspaceMap: Record<string, string> = {};
  for (const sourceProject of master.projects) {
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
      automaticDefaultWorkspaceMap[`workspace:${sourceProject.defaultWorkspaceSourceId}`] = targetWorkspaceId;
    }
  }
  const preservedDefaultWorkspaceKeys = new Set(Object.keys(automaticDefaultWorkspaceMap));
  const requestedMap = {
    ...resolution.entityIdMap,
    // The destination installation owns its Default Project Home. Archive
    // mappings must never redirect or overwrite that Workspace.
    ...automaticDefaultWorkspaceMap,
  };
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
    if (hasApplier(entity.type) && getApplier(entity.type).exists(targetId)) {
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
        return [
          key,
          {
            operation: "keep" as const,
            targetId,
            linkToProjects: false,
          },
        ];
      }
      const previewAction = diff.find((item) => `${item.type}:${item.id}` === key)?.action;
      const missing = diff.find((item) => `${item.type}:${item.id}` === key)?.missing ?? [];
      const hasUnresolvedDependency = missing.some((dependency) => !liveDependencyIdByKey[dependency]);
      if (previewAction === "missing_dep" && hasUnresolvedDependency && resolution.missingDeps === "skip") {
        return [key, { operation: "skip" as const }];
      }
      if (existingEntityIdByKey[key]) {
        const overwrite = resolution.perEntity[key] === "overwrite";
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
  return buildImportPlan({
    manifest: master,
    selectedEntityKeys: resolution.selectedEntityKeys,
    projectIdMap,
    resolutions,
    existingEntityIdByKey,
    liveDependencyIdByKey,
    targetFoldSources: discoverTargetFoldSources(),
  });
}
