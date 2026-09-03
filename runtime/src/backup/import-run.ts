// Split out of import.ts (chunk 21). Bodies verbatim by line range.
//
// Preview and apply: the two halves of running a staged import.
//
// The `schemaVersion` branching inside these two functions is deliberately
// left inline. It is interleaved with the work rather than separable, and
// extracting it would be a refactor a characterisation test would have to
// cover -- not something to do inside a split. The DISCRETE version readers
// are in import-legacy-shapes.ts.

import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { getContextSourceResourceSourceIds } from "../context-sources/service.js";
import { addProjectFoldSource } from "../context-sources/store.js";
import { orchestrationDataDir as dataDir } from "../easy-db/orchestration-store.js";
import { getOrchestrationDb as getDb, sqlParams } from "../easy-db/orchestration-store.js";
import { getMemorySystem } from "../knowledge/memory-systems.js";
import { getTaggedLogger } from "../logging/tagged-log.js";
import { installImportedProjectAvatar } from "../projects/avatars.js";
import { canonicalProjectWorkspacePath, ensureProjectDefaultWorkspace } from "../projects/setup.js";
import { parseProjectSkillEntityId, projectSkillEntityId } from "../projects/skills-store.js";
import {
  DEFAULT_PROJECT_ID,
  applyProjectGraph,
  type ProjectGraphDroppedMembership,
  exportProjectsBackupState,
  getProject,
  getProjectLink,
  listProjects,
  restoreProjectsBackupState,
  setProjectDefaultWorkspace,
  assertProjectId,
} from "../projects/store.js";
import { isStandaloneProjectWorkspaceId } from "../projects/workspace-scope.js";
import { getApplier, hasApplier, type ApplyContext } from "./apply.js";
import { writeAudit } from "./audit.js";
import { extractAllToDir, extractEntryToBuffer, readMasterManifest, safeStagingPath } from "./import-archive.js";
import {
  provisionLegacyImportedProjectDefaults,
  validateFoldSourceConnections,
  validateProjectDefaultWorkspaces,
  validateProjectLinkPolicies,
  validateV6ProjectDefaultWorkspacePlan,
} from "./import-legacy-shapes.js";
import { buildPlanForApply } from "./import-plan.js";
import { countStagedParts, importStagingDir } from "./import-staging.js";
import type { EntityDiff, ImportDiff, ImportResolution } from "./import-types.js";
import {
  validateExistingProjectDefaultWorkspaceTargets,
  validatePlannedGlobalLinkTargets,
  validatePlannedProjectDefaultWorkspaceTargets,
  validateProjectAvatarAssets,
  validateResolutionProjectIds,
  validateStagedExport,
} from "./import-validate.js";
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
import { splitFlowId } from "./pack.js";
import {
  buildImportPlan,
  proposeProjectMappings,
  type ImportPlan,
  type ProjectMappingProposal,
  type TargetFoldSource,
} from "./planner.js";
import { getImport, updateImportStatus } from "./registry.js";
import { durableFoldProjectId, PROJECT_TYPE_BY_ENTITY_TYPE } from "./scope.js";
import { sha256Buffer } from "./zip-stream.js";

/** Compute the diff for a staged import. */
export async function previewImport(importId: string): Promise<ImportDiff> {
  const rec = getImport(importId);
  if (!rec) {
    throw new Error(`import not found: ${importId}`);
  }

  const stagingDir = importStagingDir(importId);

  // Self-heal: if every part is physically present but the status never flipped
  // to "staged" (e.g. parts arrived out of order), promote in place rather than
  // refusing the preview.
  let status = rec.status;
  if (status === "uploading" && rec.partCount != null) {
    const present = countStagedParts(stagingDir);
    if (present >= rec.partCount) {
      updateImportStatus(importId, "staged", { partsReceived: present });
      status = "staged";
    }
  }
  if (status !== "staged" && status !== "previewed") {
    throw new Error(`import not staged: ${status}`);
  }

  // 1. Extract all zip parts into the staging dir.
  const partFiles = readdirSync(stagingDir)
    .filter((f) => f.startsWith("export-") && f.endsWith(".zip"))
    .toSorted();
  for (const f of partFiles) {
    await extractAllToDir(join(stagingDir, f), stagingDir);
  }

  // 2. Read the master manifest. Prefer the sidecar file if present
  //    (carries correct part checksums); otherwise read the in-zip copy.
  const master = readMasterManifest(stagingDir);
  if (!master) {
    throw new Error("master manifest not found in staged parts");
  }
  if (master.schemaVersion === 1 && master.entities.some((entity) => entity.type === "projects")) {
    throw new Error(
      "legacy Projects-table snapshots cannot be applied through project-aware import; use a V2 Project bundle",
    );
  }

  // 2b. Completeness + integrity: every declared part present, every entity's
  //     primary file present and matching its recorded checksum. Fail closed.
  validateStagedExport(master, stagingDir, partFiles.length);
  validateProjectAvatarAssets(master, stagingDir);

  // 3. Validate schema / platform.
  const schemaVersionOk = isSupportedBackupSchemaVersion(master.schemaVersion);
  const platformVersionOk = true; // permissive for v1

  const projectMappings = isMasterManifestV2(master)
    ? proposeProjectMappings(master.projects, listProjects(), DEFAULT_PROJECT_ID)
    : [];
  const previewProjectIdMap = Object.fromEntries(
    projectMappings.flatMap((mapping) =>
      mapping.targetProjectId ? [[mapping.sourceProjectId, mapping.targetProjectId]] : [],
    ),
  );

  // 4. Build diff.
  const presentIds = new Set(master.entities.map((e) => `${e.type}:${e.id}`));
  const diff: EntityDiff[] = [];
  for (const entity of master.entities) {
    const provenance = isMasterManifestV2(master)
      ? {
          addedBy: entity.addedBy,
          ...(entity.dependencyReason ? { dependencyReason: entity.dependencyReason } : {}),
        }
      : {};
    if (!hasApplier(entity.type)) {
      diff.push({
        type: entity.type,
        id: entity.id,
        name: entity.name,
        action: "new",
        ...provenance,
      });
      continue;
    }
    const applier = getApplier(entity.type);
    let previewTargetId = entity.id;
    if (entity.type === "projectSkill") {
      const source = parseProjectSkillEntityId(entity.id);
      const targetProjectId = previewProjectIdMap[source.projectId];
      if (targetProjectId) {
        previewTargetId = projectSkillEntityId({ ...source, projectId: targetProjectId });
      }
    }
    const action = applier.exists(previewTargetId) ? "collision" : "new";
    // Missing deps: any dep not present in the export itself that also
    // does not exist live.
    const missing: string[] = [];
    for (const dep of entity.deps) {
      if (presentIds.has(dep)) {
        continue;
      }
      // Use parseDepId (splits on the FIRST colon) so flow deps
      // `flow:<workspaceId>::<flowName>` resolve to the full id, not a truncated
      // one — a manual dep.split(":") would corrupt the id.
      const parsed = parseDepId(dep);
      if (!parsed || !hasApplier(parsed.type)) {
        continue;
      }
      if (!getApplier(parsed.type).exists(parsed.id)) {
        missing.push(dep);
      }
    }
    diff.push({
      type: entity.type,
      id: entity.id,
      name: entity.name,
      action: missing.length > 0 ? "missing_dep" : action,
      ...(missing.length > 0 ? { missing } : {}),
      ...provenance,
    });
  }

  updateImportStatus(importId, "previewed", {
    diffJson: JSON.stringify(diff),
  });
  writeAudit(rec.createdBy, "import.preview", importId, {
    entities: diff.length,
  });

  const requiresTargetProject =
    master.schemaVersion === 1 &&
    master.entities.some((entity) => ["agent", "workspace", "job", "flow"].includes(entity.type));

  return {
    platformVersionOk,
    schemaVersionOk,
    exportId: master.exportId,
    partCount: master.partCount,
    entities: diff,
    schemaVersion: master.schemaVersion,
    projectMappings,
    requiresTargetProject,
    projects: isMasterManifestV2(master) ? master.projects : [],
  };
}

/** Apply the import using the supplied per-entity resolution. */
/**
 * A membership whose entity is not present once the entities have been written
 * is dropped rather than applied, because writing it would recreate the
 * dangling row that inflates project counts (agency-agent#240). The plan is
 * filtered at plan time, so anything landing here is an entity whose write was
 * skipped or failed afterwards -- worth a line, never worth failing the import.
 */
export function reportDroppedMemberships(dropped: ProjectGraphDroppedMembership[]): void {
  if (dropped.length === 0) {
    return;
  }
  getTaggedLogger("backup-import").warn(
    {
      evt: "membership-entity-missing",
      count: dropped.length,
      entities: dropped
        .slice(0, 10)
        .map((membership) => `${membership.entityType}:${membership.entityId}`)
        .join(","),
    },
    "skipped project memberships whose entity is not present after import",
  );
}

export async function applyImport(
  importId: string,
  resolution: ImportResolution,
): Promise<{ applied: number; skipped: number }> {
  validateResolutionProjectIds(resolution);
  const rec = getImport(importId);
  if (!rec) {
    throw new Error(`import not found: ${importId}`);
  }
  if (rec.status !== "previewed") {
    throw new Error(`import not previewed: ${rec.status}`);
  }
  const unsupportedResolution = Object.values(resolution.perEntity).find(
    (value) => value !== "overwrite" && value !== "skip",
  );
  if (unsupportedResolution) {
    throw new Error(`unsupported collision resolution: ${unsupportedResolution}`);
  }
  if (resolution.missingDeps !== "abort" && resolution.missingDeps !== "skip") {
    throw new Error(`unsupported missing-dependency resolution: ${String(resolution.missingDeps)}`);
  }

  const stagingDir = importStagingDir(importId);
  const master = readMasterManifest(stagingDir);
  if (!master) {
    throw new Error("master manifest missing");
  }

  // Re-validate integrity right before mutating (preview may have been a while
  // ago, and apply is the destructive step).
  validateStagedExport(master, stagingDir, countStagedParts(stagingDir));
  validateProjectAvatarAssets(master, stagingDir);

  // Honour the missing-dependency policy using the diff computed at preview.
  const diff: EntityDiff[] = rec.diffJson ? (JSON.parse(rec.diffJson) as EntityDiff[]) : [];
  const unresolvedMissingDepKeys = new Set(
    diff
      .filter(
        (item) =>
          item.action === "missing_dep" &&
          (item.missing ?? []).some((dependency) => {
            const targetId = resolution.entityIdMap?.[dependency];
            const parsed = parseDepId(dependency);
            return !targetId || !parsed || !hasApplier(parsed.type) || !getApplier(parsed.type).exists(targetId);
          }),
      )
      .map((item) => `${item.type}:${item.id}`),
  );
  if (unresolvedMissingDepKeys.size > 0) {
    if (resolution.missingDeps === "abort") {
      throw new Error(`missing dependencies: ${[...unresolvedMissingDepKeys].join(", ")}`);
    }
    // "skip": entities whose deps are missing are excluded from the loop below.
  }

  const v2Master = isMasterManifestV2(master) ? master : null;
  const plan = v2Master ? buildPlanForApply(v2Master, diff, resolution) : null;
  const blockingWarnings = plan?.warnings.filter((warning) => warning.blocking) ?? [];
  if (blockingWarnings.length > 0) {
    throw new Error(`import plan has blockers: ${blockingWarnings.map((warning) => warning.code).join(", ")}`);
  }
  if (plan && resolution.expectedPlan && JSON.stringify(plan) !== JSON.stringify(resolution.expectedPlan)) {
    throw new Error("import target changed after review; rebuild the import plan");
  }
  const projectInputs =
    plan && v2Master
      ? (() => {
          const usedSourceProjectIds = new Set(plan.memberships.map((membership) => membership.sourceProjectId));
          for (const entity of plan.entities) {
            if (entity.type !== "projectSkill" || entity.operation === "skip") {
              continue;
            }
            usedSourceProjectIds.add(parseProjectSkillEntityId(entity.sourceId).projectId);
          }
          for (const connection of plan.foldSourceConnections) {
            usedSourceProjectIds.add(connection.sourceProjectId);
          }
          return v2Master.projects
            .filter((source) => usedSourceProjectIds.has(source.sourceId))
            .map((source) => {
              const targetId = plan.projectIdMap[source.sourceId];
              if (!targetId) {
                throw new Error(`source project is not mapped: ${source.sourceId}`);
              }
              return {
                sourceId: source.sourceId,
                targetId,
                name: resolution.projectCreateNames?.[source.sourceId]?.trim() || source.name,
                description: source.description,
                avatar:
                  source.avatar ??
                  (source.icon
                    ? { kind: "icon" as const, value: `lucide:${source.icon}` }
                    : { kind: "default" as const }),
                create: getProject(targetId) === null,
              };
            });
        })()
      : [];
  if (plan) {
    validateExistingProjectDefaultWorkspaceTargets(plan);
  }
  if (plan && v2Master) {
    validateV6ProjectDefaultWorkspacePlan(v2Master, plan, projectInputs);
  }
  if (
    master.schemaVersion === 1 &&
    master.entities.some((entity) => ["agent", "workspace", "job", "flow"].includes(entity.type)) &&
    !resolution.targetProjectId
  ) {
    throw new Error("target project is required for legacy V1 project-linked entities");
  }

  updateImportStatus(importId, "applying", {
    resolutionJson: JSON.stringify(plan ?? resolution),
  });

  const db = getDb();
  // Filesystem writes are not covered by the SQLite transaction, so collect
  // undo closures (run in reverse on rollback) and cleanup closures (run after
  // a successful commit, e.g. to drop snapshot backups).
  const fsUndo: Array<() => void | Promise<void>> = [];
  const fsCleanup: Array<() => void | Promise<void>> = [];
  const projectsBefore = exportProjectsBackupState();
  let projectGraphApplied = false;

  let applied = 0;
  let skipped = 0;
  const v1Memberships: Array<{
    targetProjectId: string;
    entityType: NonNullable<(typeof PROJECT_TYPE_BY_ENTITY_TYPE)[EntityType]>;
    targetEntityId: string;
    mode: "add" | "set";
  }> = [];
  try {
    // Inside the try so a BEGIN failure (e.g. a stray open transaction) lands in
    // the catch and the import goes to "failed" rather than being stranded at
    // "applying".
    db.exec("BEGIN");
    if (plan && v2Master && projectInputs.length > 0) {
      for (const projectInput of projectInputs) {
        if (!projectInput.create || projectInput.avatar.kind !== "image") {
          continue;
        }
        const source = v2Master.projects.find((project) => project.sourceId === projectInput.sourceId);
        if (!source?.avatarAsset) {
          throw new Error("project avatar asset is missing");
        }
        fsUndo.push(
          await installImportedProjectAvatar(join(stagingDir, source.avatarAsset.path), projectInput.targetId),
        );
      }
      // Create/map project containers before project-owned filesystem entities.
      applyProjectGraph({ projects: projectInputs, memberships: [] });
      projectGraphApplied = true;
    }
    const entityByKey = new Map(master.entities.map((entity) => [`${entity.type}:${entity.id}`, entity]));
    const entitiesToApply = plan
      ? plan.entities.flatMap((planned) => {
          const entity = entityByKey.get(planned.sourceKey);
          return entity ? [entity] : [];
        })
      : master.entities;
    const plannedByKey = new Map(plan?.entities.map((entity) => [entity.sourceKey, entity]) ?? []);
    for (const entity of entitiesToApply) {
      const key = `${entity.type}:${entity.id}`;
      const planned = plan ? plannedByKey.get(key) : undefined;
      if (plan && !planned) {
        continue;
      }
      if (!hasApplier(entity.type)) {
        skipped++;
        continue;
      }
      if (
        (plan && (planned!.operation === "skip" || planned!.operation === "keep")) ||
        (resolution.missingDeps === "skip" && unresolvedMissingDepKeys.has(key))
      ) {
        skipped++;
        continue;
      }
      const chosen = plan ? "overwrite" : (resolution.perEntity[key] ?? "overwrite");
      const applier = getApplier(entity.type);
      const wrote = await applier.apply(entity, {
        stagingDir,
        resolution: chosen,
        includeSecrets: master.flags.includeSecrets,
        entityIdMap: plan?.entityIdMap,
        projectIdMap: plan?.projectIdMap,
        targetId: planned?.targetId,
        fsUndo,
        fsCleanup,
      });
      if (wrote) {
        applied++;
      } else {
        skipped++;
      }
      if (!plan && resolution.targetProjectId) {
        const projectType = PROJECT_TYPE_BY_ENTITY_TYPE[entity.type];
        if (projectType && (wrote || resolution.linkExistingToProjects?.includes(key))) {
          v1Memberships.push({
            targetProjectId: resolution.targetProjectId,
            entityType: projectType,
            targetEntityId: entity.id,
            mode: wrote ? "set" : "add",
          });
        }
      }
    }
    if (plan && v2Master) {
      validatePlannedGlobalLinkTargets(plan.globalLinks);
      reportDroppedMemberships(
        applyProjectGraph({
          projects: projectInputs.map((project) => ({ ...project, create: false })),
          memberships: plan.memberships.map((membership) => ({
            targetProjectId: membership.targetProjectId,
            entityType: membership.entityType,
            targetEntityId: membership.targetEntityId,
            mode: membership.mode,
            access: membership.access,
          })),
          globalLinks: plan.globalLinks.map((link) => ({
            entityType: link.entityType,
            targetEntityId: link.targetEntityId,
            access: link.access,
          })),
        }).droppedMemberships,
      );
      if (projectInputs.length > 0 || plan.memberships.length > 0 || plan.globalLinks.length > 0) {
        projectGraphApplied = true;
      }
      validatePlannedProjectDefaultWorkspaceTargets(plan);
      for (const projectDefault of plan.projectDefaultWorkspaces) {
        setProjectDefaultWorkspace(projectDefault.targetProjectId, projectDefault.targetWorkspaceId);
      }
      if (plan.foldSourceConnections.length > 0) {
        projectGraphApplied = true;
        const resourceDerivedSourceIds = getContextSourceResourceSourceIds();
        for (const connection of plan.foldSourceConnections) {
          if (resourceDerivedSourceIds.has(connection.targetSourceId)) {
            throw new Error(
              `Fold source '${connection.targetSourceId}' is now managed through its Memory Space or Workspace`,
            );
          }
          addProjectFoldSource(connection.targetProjectId, connection.targetSourceId, connection.priority);
        }
      }
    } else if (resolution.targetProjectId && v1Memberships.length > 0) {
      const target = getProject(resolution.targetProjectId);
      if (!target) {
        throw new Error(`target project not found: ${resolution.targetProjectId}`);
      }
      reportDroppedMemberships(
        applyProjectGraph({
          projects: [
            {
              targetId: target.id,
              name: target.name,
              description: target.description,
              avatar: target.avatar,
              create: false,
            },
          ],
          memberships: v1Memberships,
        }).droppedMemberships,
      );
      projectGraphApplied = true;
    }
    if (plan && v2Master && v2Master.schemaVersion < 6) {
      await provisionLegacyImportedProjectDefaults(projectInputs, fsUndo);
    }
    db.exec("COMMIT");
  } catch (err) {
    const compensationErrors: string[] = [];
    try {
      db.exec("ROLLBACK");
    } catch {
      // already rolled back / no active txn
    }
    for (const undo of fsUndo.toReversed()) {
      try {
        await undo();
      } catch {
        compensationErrors.push("resource compensation failed");
      }
    }
    if (projectGraphApplied) {
      try {
        restoreProjectsBackupState(projectsBefore);
      } catch (restoreError) {
        compensationErrors.push(
          restoreError instanceof Error ? restoreError.message : "project graph compensation failed",
        );
      }
    }
    const msg = err instanceof Error ? err.message : String(err);
    const needsAttention = compensationErrors.length > 0;
    updateImportStatus(importId, needsAttention ? "needs_attention" : "failed", {
      error: needsAttention ? `${msg}; ${compensationErrors.join("; ")}` : msg,
    });
    writeAudit(rec.createdBy, needsAttention ? "import.needs_attention" : "import.failed", importId, {
      error: msg,
      ...(needsAttention ? { compensationErrors } : {}),
    });
    throw err;
  }

  // Committed — drop filesystem snapshot backups.
  for (const done of fsCleanup) {
    try {
      await done();
    } catch {
      // best-effort cleanup
    }
  }
  updateImportStatus(importId, "applied", { appliedAt: Date.now() });
  writeAudit(rec.createdBy, "import.apply", importId, { applied, skipped });
  return { applied, skipped };
}
