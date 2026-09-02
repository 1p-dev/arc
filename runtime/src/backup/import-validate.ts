// Split out of import.ts (chunk 21). Bodies verbatim by line range.
//
// Validating a staged archive before anything is written: the Fold sources
// available on this instance, the archive's own integrity, the targets a plan
// names, the resolution's project ids, and the avatar assets it claims.

import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_PROJECT_ID,
  assertProjectId,
  getProject,
  getProjectLink,
  listProjects,
} from "../projects/store.js";
import { isStandaloneProjectWorkspaceId } from "../projects/workspace-scope.js";
import {
  parseProjectSkillEntityId,
  projectSkillEntityId,
} from "../projects/skills-store.js";
import {
  isFoldProjectUuid,
  isManifestGlobalLinkEntityType,
  isMasterManifest,
  isMasterManifestV2,
  isMasterManifestV4,
  isMasterManifestV5,
  isMasterManifestV6,
  isSupportedBackupSchemaVersion,
  parseDepId,
  validateManifestProjectIds,
  type EntityType,
  type ManifestEntity,
  type ManifestProject,
  type MasterManifest,
  type MasterManifestV2,
} from "./manifest.js";
import {
  buildImportPlan,
  proposeProjectMappings,
  type ImportPlan,
  type ProjectMappingProposal,
  type TargetFoldSource,
} from "./planner.js";
import { listManualFoldSources } from "../context-sources/store.js";
import { getContextSourceResourceSourceIds } from "../context-sources/service.js";
import { durableFoldProjectId } from "./scope.js";
import {
  getOrchestrationDb as getDb,
  sqlParams,
} from "../easy-db/orchestration-store.js";
import { getMemorySystem } from "../knowledge/memory-systems.js";
import { safeStagingPath } from "./import-archive.js";
import { getApplier, hasApplier } from "./apply.js";
import { sha256Buffer } from "./zip-stream.js";
import type { ImportResolution } from "./import-types.js";
import {
  validateFoldSourceConnections,
  validateProjectDefaultWorkspaces,
  validateProjectLinkPolicies,
} from "./import-legacy-shapes.js";

export function discoverTargetFoldSources(): TargetFoldSource[] {
  const resourceDerivedSourceIds = getContextSourceResourceSourceIds();
  return listManualFoldSources().flatMap((source) => {
    if (resourceDerivedSourceIds.has(source.id)) return [];
    const foldProjectId = durableFoldProjectId(source);
    return foldProjectId
      ? [{ sourceId: source.id, foldProjectId }]
      : [];
  });
}

/**
 * Completeness + integrity gate. Throws if a declared part is missing or any
 * entity's primary file is absent or its checksum doesn't match. Entity paths
 * come from a (possibly hostile) manifest, so they are containment-checked
 * against the staging dir before being read.
 */
export function validateStagedExport(
  master: MasterManifest,
  stagingDir: string,
  partsPresent: number,
): void {
  validateManifestProjectIds(master);
  validateProjectLinkPolicies(master, stagingDir);
  validateProjectDefaultWorkspaces(master, stagingDir);
  validateFoldSourceConnections(master);
  if (typeof master.partCount === "number" && partsPresent < master.partCount) {
    throw new Error(
      `incomplete import: ${partsPresent} of ${master.partCount} parts present`,
    );
  }
  for (const entity of master.entities) {
    if (!hasApplier(entity.type)) continue;
    const abs = safeStagingPath(stagingDir, entity.path);
    if (!existsSync(abs)) {
      throw new Error(
        `missing entity file in archive: ${entity.type}:${entity.id} (${entity.path})`,
      );
    }
    if (entity.sha256) {
      const actual = sha256Buffer(readFileSync(abs));
      if (actual !== entity.sha256) {
        throw new Error(
          `checksum mismatch for ${entity.type}:${entity.id} (${entity.path})`,
        );
      }
    }
  }
}

export function validatePlannedGlobalLinkTargets(links: ImportPlan["globalLinks"]): void {
  const workspaceById = getDb().prepare(
    "SELECT kind, agentId FROM workspaces WHERE id = ?",
  );
  for (const link of links) {
    if (link.entityType === "memory") {
      const memory = getMemorySystem(link.targetEntityId);
      if (!memory || memory.space_kind !== "shared" || memory.owner_agent_id !== null) {
        throw new Error(`invalid global link target: ${link.targetEntityId}`);
      }
      continue;
    }
    const workspace = workspaceById.get(link.targetEntityId) as
      | { kind: string | null; agentId: string | null }
      | undefined;
    if (
      !workspace ||
      workspace.kind === "agent" ||
      (typeof workspace.agentId === "string" && workspace.agentId.trim() !== "")
    ) {
      throw new Error(`invalid global link target: ${link.targetEntityId}`);
    }
  }
}

export function validatePlannedProjectDefaultWorkspaceTargets(plan: ImportPlan): void {
  for (const projectDefault of plan.projectDefaultWorkspaces) {
    const link = getProjectLink(
      projectDefault.targetProjectId,
      "workspace",
      projectDefault.targetWorkspaceId,
    );
    if (!isStandaloneProjectWorkspaceId(projectDefault.targetWorkspaceId) ||
        link?.access !== "manage") {
      throw new Error(
        `invalid Project default Workspace target: ${projectDefault.targetWorkspaceId}`,
      );
    }
  }
}

/**
 * Validate pre-existing targets before an entity applier can mutate their
 * ownership metadata. A standalone archive Workspace must never be allowed to
 * turn an agent- or Memory-owned target into a seemingly standalone Project
 * default by overwriting agentId/kind first and validating afterwards.
 */
export function validateExistingProjectDefaultWorkspaceTargets(plan: ImportPlan): void {
  for (const projectDefault of plan.projectDefaultWorkspaces) {
    if (!getApplier("workspace").exists(projectDefault.targetWorkspaceId)) continue;
    if (!isStandaloneProjectWorkspaceId(projectDefault.targetWorkspaceId)) {
      throw new Error(
        `invalid existing Project default Workspace target: ${projectDefault.targetWorkspaceId}`,
      );
    }
  }
}

export function validateResolutionProjectIds(resolution: ImportResolution): void {
  if (resolution.targetProjectId !== undefined) {
    assertProjectId(resolution.targetProjectId);
  }
  for (const [sourceProjectId, targetProjectId] of Object.entries(
    resolution.projectIdMap ?? {},
  )) {
    assertProjectId(sourceProjectId);
    assertProjectId(targetProjectId);
  }
  for (const sourceProjectId of Object.keys(resolution.projectCreateNames ?? {})) {
    assertProjectId(sourceProjectId);
  }
}

export function validateProjectAvatarAssets(master: MasterManifest, stagingDir: string): void {
  if (!isMasterManifestV2(master)) return;
  for (const project of master.projects) {
    if (project.avatar?.kind === "image" && !project.avatarAsset) {
      throw new Error(`missing project avatar asset: ${project.sourceId}`);
    }
    if (!project.avatarAsset) continue;
    if (typeof project.avatarAsset.path !== "string" ||
        !Number.isSafeInteger(project.avatarAsset.bytes) ||
        project.avatarAsset.bytes < 1 ||
        !/^[a-f0-9]{64}$/.test(project.avatarAsset.sha256)) {
      throw new Error(`invalid project avatar metadata: ${project.sourceId}`);
    }
    const abs = safeStagingPath(stagingDir, project.avatarAsset.path);
    if (!existsSync(abs)) {
      throw new Error(`missing project avatar asset: ${project.sourceId}`);
    }
    const data = readFileSync(abs);
    if (data.length !== project.avatarAsset.bytes ||
        sha256Buffer(data) !== project.avatarAsset.sha256) {
      throw new Error(`checksum mismatch for project avatar: ${project.sourceId}`);
    }
  }
}

