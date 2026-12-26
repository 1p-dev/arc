// Split out of import.ts (chunk 21). Bodies verbatim by line range.
//
// Validating a staged archive before anything is written: the Fold sources
// available on this instance, the archive's own integrity, the targets a plan
// names, the resolution's project ids, and the avatar assets it claims.

import { existsSync, lstatSync, readFileSync } from "node:fs";
import { getContextSourceResourceSourceIds } from "../context-sources/service.js";
import { listManualFoldSources } from "../context-sources/store.js";
import { getMemorySystem } from "../knowledge/memory-systems.js";
import { getOrchestrationDb as getDb } from "../player-one-db/orchestration-store.js";
import { assertProjectId, getProjectLink } from "../projects/store.js";
import { isStandaloneProjectWorkspaceId } from "../projects/workspace-scope.js";
import { getApplier, hasApplier } from "./apply.js";
import type { PreviewItemProblemCode } from "./full-contracts.js";
import { MAX_IN_MEMORY_ENTRY_BYTES, safeStagingPath } from "./import-archive.js";
import {
  validateFoldSourceConnections,
  validateProjectDefaultWorkspaces,
  validateProjectLinkPolicies,
} from "./import-legacy-shapes.js";
import type { ImportResolution } from "./import-types.js";
import {
  isMasterManifestV2,
  validateManifestProjectIds,
  type ManifestEntity,
  type MasterManifest,
} from "./manifest.js";
import { type ImportPlan, type TargetFoldSource } from "./planner.js";
import { durableFoldProjectId } from "./scope.js";
import { sha256Buffer } from "./zip-stream.js";

export function discoverTargetFoldSources(): TargetFoldSource[] {
  const resourceDerivedSourceIds = getContextSourceResourceSourceIds();
  return listManualFoldSources().flatMap((source) => {
    if (resourceDerivedSourceIds.has(source.id)) {
      return [];
    }
    const foldProjectId = durableFoldProjectId(source);
    return foldProjectId ? [{ sourceId: source.id, foldProjectId }] : [];
  });
}

/** One entity of the archive whose primary file a restore cannot use, and why. */
export interface EntityFileProblem {
  entity: ManifestEntity;
  problem: PreviewItemProblemCode;
}

/**
 * Completeness + integrity gate. Throws when the archive as a whole cannot be
 * restored: a declared part missing, or a project graph that is not valid.
 * An entity whose primary file is absent, is not the file the backup recorded,
 * is larger than a restore reads or lies outside the staging dir is one item
 * that cannot be restored, not a broken archive: it is returned, so the
 * preview leaves it out and names it, and the rest of the backup restores.
 * Entity paths come from a (possibly hostile) manifest, so they are
 * containment-checked against the staging dir before being read.
 */
export function validateStagedExport(
  master: MasterManifest,
  stagingDir: string,
  partsPresent: number,
): EntityFileProblem[] {
  validateManifestProjectIds(master);
  validateProjectLinkPolicies(master, stagingDir);
  validateProjectDefaultWorkspaces(master, stagingDir);
  validateFoldSourceConnections(master);
  if (typeof master.partCount === "number" && partsPresent < master.partCount) {
    throw new Error(`incomplete import: ${partsPresent} of ${master.partCount} parts present`);
  }
  const problems: EntityFileProblem[] = [];
  for (const entity of master.entities) {
    if (!hasApplier(entity.type)) {
      continue;
    }
    const problem = entityFileProblem(entity, stagingDir);
    if (problem) {
      problems.push({ entity, problem });
    }
  }
  return problems;
}

/** Why an entity's primary file cannot be used, or null when it is there and is the file the backup recorded. */
function entityFileProblem(entity: ManifestEntity, stagingDir: string): PreviewItemProblemCode | null {
  if (typeof entity.path !== "string" || entity.path === "") {
    return "missing_file";
  }
  let abs: string;
  try {
    abs = safeStagingPath(stagingDir, entity.path);
  } catch {
    return "unsafe_path";
  }
  let size: number;
  try {
    // Never through a link: what the preview extracted is plain files.
    const stat = lstatSync(abs);
    if (!stat.isFile()) {
      return "missing_file";
    }
    size = stat.size;
  } catch {
    return "missing_file";
  }
  if (entity.sha256) {
    // Read whole to hash it, as its applier will read it: never past the in-memory bound.
    if (size > MAX_IN_MEMORY_ENTRY_BYTES) {
      return "too_large";
    }
    if (sha256Buffer(readFileSync(abs)) !== entity.sha256) {
      return "checksum_mismatch";
    }
  }
  return null;
}

/**
 * Refuses an every-project link to anything but a shared space or Workspace
 * no agent owns. `connected` names the memories connected from an account
 * whose rows the restore admitted from the archive's own dump and brings at
 * the next boot (`import-connected-memories.ts`); a link to any other id is
 * checked as a Memory Space's, so one a hostile archive calls "connected" is
 * refused unless it is a shared space.
 */
export function validatePlannedGlobalLinkTargets(
  links: ImportPlan["globalLinks"],
  connected: ReadonlySet<string> = new Set(),
): void {
  const workspaceById = getDb().prepare("SELECT kind, agentId FROM workspaces WHERE id = ?");
  for (const link of links) {
    if (link.entityType === "memory" && connected.has(link.targetEntityId)) {
      continue;
    }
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

export function validatePlannedProjectDefaultWorkspaceTargets(planned: ImportPlan["projectDefaultWorkspaces"]): void {
  for (const projectDefault of planned) {
    const link = getProjectLink(projectDefault.targetProjectId, "workspace", projectDefault.targetWorkspaceId);
    if (!isStandaloneProjectWorkspaceId(projectDefault.targetWorkspaceId) || link?.access !== "manage") {
      throw new Error(`invalid Project default Workspace target: ${projectDefault.targetWorkspaceId}`);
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
    if (!getApplier("workspace").exists(projectDefault.targetWorkspaceId)) {
      continue;
    }
    if (!isStandaloneProjectWorkspaceId(projectDefault.targetWorkspaceId)) {
      throw new Error(`invalid existing Project default Workspace target: ${projectDefault.targetWorkspaceId}`);
    }
  }
}

export function validateResolutionProjectIds(resolution: ImportResolution): void {
  if (resolution.targetProjectId !== undefined) {
    assertProjectId(resolution.targetProjectId);
  }
  for (const [sourceProjectId, targetProjectId] of Object.entries(resolution.projectIdMap ?? {})) {
    assertProjectId(sourceProjectId);
    assertProjectId(targetProjectId);
  }
  for (const sourceProjectId of Object.keys(resolution.projectCreateNames ?? {})) {
    assertProjectId(sourceProjectId);
  }
}

export function validateProjectAvatarAssets(master: MasterManifest, stagingDir: string): void {
  if (!isMasterManifestV2(master)) {
    return;
  }
  for (const project of master.projects) {
    if (project.avatar?.kind === "image" && !project.avatarAsset) {
      throw new Error(`missing project avatar asset: ${project.sourceId}`);
    }
    if (!project.avatarAsset) {
      continue;
    }
    if (
      typeof project.avatarAsset.path !== "string" ||
      !Number.isSafeInteger(project.avatarAsset.bytes) ||
      project.avatarAsset.bytes < 1 ||
      !/^[a-f0-9]{64}$/.test(project.avatarAsset.sha256)
    ) {
      throw new Error(`invalid project avatar metadata: ${project.sourceId}`);
    }
    const abs = safeStagingPath(stagingDir, project.avatarAsset.path);
    if (!existsSync(abs)) {
      throw new Error(`missing project avatar asset: ${project.sourceId}`);
    }
    const data = readFileSync(abs);
    if (data.length !== project.avatarAsset.bytes || sha256Buffer(data) !== project.avatarAsset.sha256) {
      throw new Error(`checksum mismatch for project avatar: ${project.sourceId}`);
    }
  }
}
