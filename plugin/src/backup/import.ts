// Import orchestrator: parses the master manifest from staged zip parts,
// extracts entries into a staging directory, computes a diff against live
// state, and applies the import per the user's resolution.

import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import yauzl from "yauzl";
import { dataDir, getDb } from "../db.js";
import { mutateConfigFile } from "../config-write.js";
import { getMemorySystem } from "../memory-systems.js";
import type { CollisionResolution } from "./apply.js";
import { getApplier, hasApplier, snapshotOpenClawConfigUndo } from "./apply.js";
import { writeAudit } from "./audit.js";
import { sha256Buffer } from "./zip-stream.js";
import {
  isFoldProjectUuid,
  isMasterManifest,
  isMasterManifestV2,
  isMasterManifestV4,
  isMasterManifestV5,
  isMasterManifestV6,
  isManifestGlobalLinkEntityType,
  isSupportedBackupSchemaVersion,
  parseDepId,
  validateManifestProjectIds,
  type EntityType,
  type ManifestEntity,
  type MasterManifest,
  type MasterManifestV2,
  type ManifestProject,
} from "./manifest.js";
import {
  buildImportPlan,
  proposeProjectMappings,
  type ImportPlan,
  type ProjectMappingProposal,
  type TargetFoldSource,
} from "./planner.js";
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
} from "../projects.js";
import { isStandaloneProjectWorkspaceId } from "../project-workspace-scope.js";
import { getTaggedLogger } from "../log.js";
import {
  canonicalProjectWorkspacePath,
  ensureProjectDefaultWorkspace,
} from "../project-setup.js";
import { installImportedProjectAvatar } from "../project-avatars.js";
import { durableFoldProjectId, PROJECT_TYPE_BY_ENTITY_TYPE } from "./scope.js";
import { splitFlowId } from "./pack.js";
import {
  assertProjectId,
  parseProjectSkillEntityId,
  projectSkillEntityId,
} from "openclaw/plugin-sdk/projects";
import {
  addProjectFoldSource,
  listManualFoldSources,
} from "openclaw/plugin-sdk/context-sources";
import { getContextSourceResourceSourceIds } from "../context-sources.js";
import {
  createImport,
  getImport,
  updateImportStatus,
  type ImportRecord,
} from "./registry.js";

export interface EntityDiff {
  type: EntityType;
  id: string;
  name: string;
  action: "new" | "collision" | "missing_dep";
  missing?: string[]; // for missing_dep
  addedBy?: "selection" | "dependency";
  dependencyReason?: string;
}

export interface ImportDiff {
  platformVersionOk: boolean;
  schemaVersionOk: boolean;
  exportId: string;
  partCount: number;
  entities: EntityDiff[];
  schemaVersion: number;
  projectMappings: ProjectMappingProposal[];
  requiresTargetProject: boolean;
  projects: ManifestProject[];
}

export interface ImportResolution {
  /** Per-entity resolution keyed by `<type>:<id>`. */
  perEntity: Record<string, CollisionResolution>;
  /** What to do about missing deps. V2 never creates fake stubs. */
  missingDeps: "abort" | "skip";
  /** Optional logical subset. Dependencies are closure-added by the planner. */
  selectedEntityKeys?: string[];
  /** Confirmed source-project to target-project mappings. */
  projectIdMap?: Record<string, string>;
  projectCreateNames?: Record<string, string>;
  /** Reviewed source logical key to target entity id mappings. */
  entityIdMap?: Record<string, string>;
  /** V1 fallback project for project-linked resources. */
  targetProjectId?: string;
  /** Existing resources only join mapped projects when explicitly selected. */
  linkExistingToProjects?: string[];
  /** Server-generated plan the operator reviewed. Apply rejects target drift. */
  expectedPlan?: ImportPlan;
}

export function importStagingDir(importId: string): string {
  const dir = join(dataDir(), "backups", "imports", importId);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Create a new import record; caller uploads parts via HTTP after this. */
export function createImportRecord(actor: string): ImportRecord {
  const id = randomUUID().replace(/-/g, "").slice(0, 22);
  importStagingDir(id); // ensure dir exists
  const rec = createImport(id, actor);
  writeAudit(actor, "import.upload", id, {});
  return rec;
}

/** Count the distinct zip parts physically present in a staging dir. */
function countStagedParts(stagingDir: string): number {
  try {
    return readdirSync(stagingDir).filter(
      (f) => f.startsWith("export-") && f.endsWith(".zip"),
    ).length;
  } catch {
    return 0;
  }
}

/**
 * Called after a part upload completes (the HTTP handler has already moved the
 * file into the staging dir). Recomputes the part count from what is physically
 * present (idempotent — a re-dropped part can't inflate it), learns
 * exportId/partCount the first time any manifest-bearing part is seen, and
 * promotes the import to "staged" as soon as every part has arrived.
 *
 * The master manifest lands in the LAST part, so we must NOT gate promotion on
 * a particular upload carrying it; the recompute-every-time approach makes the
 * transition independent of part arrival order.
 */
export async function onPartUploaded(
  importId: string,
  _partPath: string,
  partFilename: string,
): Promise<void> {
  const rec = getImport(importId);
  if (!rec) throw new Error(`import not found: ${importId}`);

  const stagingDir = importStagingDir(importId);
  const partsReceived = countStagedParts(stagingDir);

  let partCount = rec.partCount;
  let exportId = rec.exportId;
  if (partCount == null) {
    const buf = await extractEntryToBuffer(
      join(stagingDir, partFilename),
      "manifest.json",
    );
    if (buf) {
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(buf.toString("utf-8"));
      } catch {
        parsed = null;
      }
      if (parsed && typeof parsed === "object" && isMasterManifest(parsed as MasterManifest)) {
        const master = parsed as MasterManifest;
        partCount = master.partCount;
        exportId = master.exportId;
      }
    }
  }

  const complete =
    rec.status === "uploading" && partCount != null && partsReceived >= partCount;
  updateImportStatus(importId, complete ? "staged" : rec.status, {
    partsReceived,
    partCount: partCount ?? undefined,
    exportId: exportId ?? undefined,
  });
  if (complete) {
    writeAudit(rec.createdBy, "import.staged", importId, { exportId, partCount });
  }
}

/** Compute the diff for a staged import. */
export async function previewImport(importId: string): Promise<ImportDiff> {
  const rec = getImport(importId);
  if (!rec) throw new Error(`import not found: ${importId}`);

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
    .sort();
  for (const f of partFiles) {
    await extractAllToDir(join(stagingDir, f), stagingDir);
  }

  // 2. Read the master manifest. Prefer the sidecar file if present
  //    (carries correct part checksums); otherwise read the in-zip copy.
  const master = readMasterManifest(stagingDir);
  if (!master) throw new Error("master manifest not found in staged parts");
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
      mapping.targetProjectId ? [[mapping.sourceProjectId, mapping.targetProjectId]] : []
    ),
  );

  // 4. Build diff.
  const presentIds = new Set(
    master.entities.map((e) => `${e.type}:${e.id}`),
  );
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
      if (presentIds.has(dep)) continue;
      // Use parseDepId (splits on the FIRST colon) so flow deps
      // `flow:<workspaceId>::<flowName>` resolve to the full id, not a truncated
      // one — a manual dep.split(":") would corrupt the id.
      const parsed = parseDepId(dep);
      if (!parsed || !hasApplier(parsed.type)) continue;
      if (!getApplier(parsed.type).exists(parsed.id)) missing.push(dep);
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

  const requiresTargetProject = master.schemaVersion === 1 && master.entities.some(
    (entity) => ["agent", "workspace", "job", "flow"].includes(entity.type),
  );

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
function reportDroppedMemberships(dropped: ProjectGraphDroppedMembership[]): void {
  if (dropped.length === 0) return;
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
  if (!rec) throw new Error(`import not found: ${importId}`);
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
  if (!master) throw new Error("master manifest missing");

  // Re-validate integrity right before mutating (preview may have been a while
  // ago, and apply is the destructive step).
  validateStagedExport(master, stagingDir, countStagedParts(stagingDir));
  validateProjectAvatarAssets(master, stagingDir);

  // Honour the missing-dependency policy using the diff computed at preview.
  const diff: EntityDiff[] = rec.diffJson
    ? (JSON.parse(rec.diffJson) as EntityDiff[])
    : [];
  const unresolvedMissingDepKeys = new Set(
    diff.filter((item) => item.action === "missing_dep" && (item.missing ?? []).some((dependency) => {
      const targetId = resolution.entityIdMap?.[dependency];
      const parsed = parseDepId(dependency);
      return !targetId || !parsed || !hasApplier(parsed.type) || !getApplier(parsed.type).exists(targetId);
    })).map((item) => `${item.type}:${item.id}`),
  );
  if (unresolvedMissingDepKeys.size > 0) {
    if (resolution.missingDeps === "abort") {
      throw new Error(
        `missing dependencies: ${[...unresolvedMissingDepKeys].join(", ")}`,
      );
    }
    // "skip": entities whose deps are missing are excluded from the loop below.
  }

  const v2Master = isMasterManifestV2(master) ? master : null;
  const plan = v2Master
    ? buildPlanForApply(v2Master, diff, resolution)
    : null;
  const blockingWarnings = plan?.warnings.filter((warning) => warning.blocking) ?? [];
  if (blockingWarnings.length > 0) {
    throw new Error(`import plan has blockers: ${blockingWarnings.map((warning) => warning.code).join(", ")}`);
  }
  if (plan && resolution.expectedPlan && JSON.stringify(plan) !== JSON.stringify(resolution.expectedPlan)) {
    throw new Error("import target changed after review; rebuild the import plan");
  }
  const projectInputs = plan && v2Master
    ? (() => {
        const usedSourceProjectIds = new Set(
          plan.memberships.map((membership) => membership.sourceProjectId),
        );
        for (const entity of plan.entities) {
          if (entity.type !== "projectSkill" || entity.operation === "skip") continue;
          usedSourceProjectIds.add(parseProjectSkillEntityId(entity.sourceId).projectId);
        }
        for (const connection of plan.foldSourceConnections) {
          usedSourceProjectIds.add(connection.sourceProjectId);
        }
        return v2Master.projects
          .filter((source) => usedSourceProjectIds.has(source.sourceId))
          .map((source) => {
            const targetId = plan.projectIdMap[source.sourceId];
            if (!targetId) throw new Error(`source project is not mapped: ${source.sourceId}`);
            return {
              sourceId: source.sourceId,
              targetId,
              name: resolution.projectCreateNames?.[source.sourceId]?.trim() || source.name,
              description: source.description,
              avatar: source.avatar ?? (source.icon
                ? { kind: "icon" as const, value: `lucide:${source.icon}` }
                : { kind: "default" as const }),
              create: getProject(targetId) === null,
            };
          });
      })()
    : [];
  if (plan) validateExistingProjectDefaultWorkspaceTargets(plan);
  if (plan && v2Master) validateV6ProjectDefaultWorkspacePlan(v2Master, plan, projectInputs);
  if (master.schemaVersion === 1 && master.entities.some(
    (entity) => ["agent", "workspace", "job", "flow"].includes(entity.type),
  ) && !resolution.targetProjectId) {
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
  // openclaw.json + the per-agent mirror files are written outside the DB;
  // snapshot them so an agent apply can be rolled back atomically — only needed
  // when the import actually includes an agent.
  if (master.entities.some((e) => e.type === "agent")) {
    fsUndo.push(snapshotOpenClawConfigUndo());
  }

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
        if (!projectInput.create || projectInput.avatar.kind !== "image") continue;
        const source = v2Master.projects.find((project) => project.sourceId === projectInput.sourceId);
        if (!source?.avatarAsset) throw new Error("project avatar asset is missing");
        fsUndo.push(await installImportedProjectAvatar(
          join(stagingDir, source.avatarAsset.path),
          projectInput.targetId,
        ));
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
      if (plan && !planned) continue;
      if (!hasApplier(entity.type)) {
        skipped++;
        continue;
      }
      if ((plan && (planned!.operation === "skip" || planned!.operation === "keep")) ||
          (resolution.missingDeps === "skip" && unresolvedMissingDepKeys.has(key))) {
        skipped++;
        continue;
      }
      const chosen = plan ? "overwrite" : resolution.perEntity[key] ?? "overwrite";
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
      if (wrote) applied++;
      else skipped++;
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
      reportDroppedMemberships(applyProjectGraph({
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
      }).droppedMemberships);
      if (projectInputs.length > 0 || plan.memberships.length > 0 || plan.globalLinks.length > 0) {
        projectGraphApplied = true;
      }
      validatePlannedProjectDefaultWorkspaceTargets(plan);
      for (const projectDefault of plan.projectDefaultWorkspaces) {
        setProjectDefaultWorkspace(
          projectDefault.targetProjectId,
          projectDefault.targetWorkspaceId,
        );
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
          addProjectFoldSource(
            connection.targetProjectId,
            connection.targetSourceId,
            connection.priority,
          );
        }
      }
    } else if (resolution.targetProjectId && v1Memberships.length > 0) {
      const target = getProject(resolution.targetProjectId);
      if (!target) throw new Error(`target project not found: ${resolution.targetProjectId}`);
      reportDroppedMemberships(applyProjectGraph({
        projects: [{
          targetId: target.id,
          name: target.name,
          description: target.description,
          avatar: target.avatar,
          create: false,
        }],
        memberships: v1Memberships,
      }).droppedMemberships);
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
    for (const undo of fsUndo.reverse()) {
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
    // Re-sync the gateway's runtime snapshot with the rolled-back disk state
    // (#139): the forward agent apply persisted via the snapshot-refreshing
    // path, but the undo above restores the file raw -- without this, the
    // stale snapshot still holds the rolled-back agent and the gateway's next
    // own write would re-persist it (the #137 clobber mechanism on the
    // rollback path). A no-op mutation rewrites the restored state through
    // the standard path, refreshing the snapshot. Best-effort: if the
    // restored config cannot be re-persisted, the stale-snapshot window
    // remains until the next successful config write, same as before.
    if (fsUndo.length > 0) {
      try {
        await mutateConfigFile(() => true);
      } catch {
        // best-effort snapshot resync
      }
    }
    const msg = err instanceof Error ? err.message : String(err);
    const needsAttention = compensationErrors.length > 0;
    updateImportStatus(importId, needsAttention ? "needs_attention" : "failed", {
      error: needsAttention ? `${msg}; ${compensationErrors.join("; ")}` : msg,
    });
    writeAudit(
      rec.createdBy,
      needsAttention ? "import.needs_attention" : "import.failed",
      importId,
      { error: msg, ...(needsAttention ? { compensationErrors } : {}) },
    );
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

export function planImport(importId: string, resolution: ImportResolution): ImportPlan | null {
  const rec = getImport(importId);
  if (!rec) throw new Error(`import not found: ${importId}`);
  if (rec.status !== "previewed") throw new Error(`import not previewed: ${rec.status}`);
  const master = readMasterManifest(importStagingDir(importId));
  if (!master) throw new Error("master manifest missing");
  if (!isMasterManifestV2(master)) return null;
  const diff = rec.diffJson ? JSON.parse(rec.diffJson) as EntityDiff[] : [];
  return buildPlanForApply(master, diff, resolution);
}

function buildPlanForApply(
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
    if (archiveKeys.has(sourceKey)) continue;
    const targetId = targetIdRaw.trim();
    if (!targetId) continue;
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
    if (!sourceProject.isDefault || !sourceProject.defaultWorkspaceSourceId) continue;
    const targetProjectId = projectIdMap[sourceProject.sourceId];
    const targetWorkspaceId = targetProjectId
      ? getProject(targetProjectId)?.defaultWorkspaceId
      : null;
    const targetLink = targetWorkspaceId
      ? getProjectLink(targetProjectId!, "workspace", targetWorkspaceId)
      : null;
    if (targetWorkspaceId && getApplier("workspace").exists(targetWorkspaceId) &&
        isStandaloneProjectWorkspaceId(targetWorkspaceId) && targetLink?.access === "manage") {
      automaticDefaultWorkspaceMap[`workspace:${sourceProject.defaultWorkspaceSourceId}`] =
        targetWorkspaceId;
    }
  }
  const preservedDefaultWorkspaceKeys = new Set(
    Object.keys(automaticDefaultWorkspaceMap),
  );
  const requestedMap = {
    ...(resolution.entityIdMap ?? {}),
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
      if (requestedMap[key]?.trim() && requestedMap[key]!.trim() !== mappedTarget) {
        throw new Error(`project skill target is derived from its project mapping: ${key}`);
      }
      targetId = mappedTarget;
    } else if (entity.type === "flow" && !requestedMap[key]) {
      const sourceFlow = splitFlowId(entity.id);
      const targetWorkspaceId = requestedMap[`workspace:${sourceFlow.workspaceId}`]?.trim()
        || sourceFlow.workspaceId;
      targetId = `${targetWorkspaceId}::${sourceFlow.flowName}`;
    }
    if (!targetId) throw new Error(`target entity id is required: ${key}`);
    if (targetId !== entity.id && !["agent", "workspace", "job", "flow", "flowProvider", "scheduledTask", "projectSkill"].includes(entity.type)) {
      throw new Error(`copy/reference rewriting is not supported for ${key}`);
    }
    requestedTargetIdByKey[key] = targetId;
  }
  for (const entity of master.entities) {
    const key = `${entity.type}:${entity.id}`;
    const targetId = requestedTargetIdByKey[key]!;
    if (hasApplier(entity.type) && getApplier(entity.type).exists(targetId)) {
      existingEntityIdByKey[key] = targetId;
    } else if (resolution.entityIdMap?.[key]?.trim() && targetId !== entity.id) {
      throw new Error(`mapped target entity does not exist: ${key} -> ${targetId}`);
    }
  }
  const linkExisting = new Set(resolution.linkExistingToProjects ?? []);
  const resolutions = Object.fromEntries(master.entities.map((entity) => {
    const key = `${entity.type}:${entity.id}`;
    const targetId = requestedTargetIdByKey[key]!;
    if (preservedDefaultWorkspaceKeys.has(key)) {
      return [key, {
        operation: "keep" as const,
        targetId,
        linkToProjects: false,
      }];
    }
    const previewAction = diff.find((item) => `${item.type}:${item.id}` === key)?.action;
    const missing = diff.find((item) => `${item.type}:${item.id}` === key)?.missing ?? [];
    const hasUnresolvedDependency = missing.some((dependency) => !liveDependencyIdByKey[dependency]);
    if (previewAction === "missing_dep" && hasUnresolvedDependency && resolution.missingDeps === "skip") {
      return [key, { operation: "skip" as const }];
    }
    if (existingEntityIdByKey[key]) {
      const overwrite = resolution.perEntity[key] === "overwrite";
      return [key, {
        operation: overwrite ? "overwrite" as const : "keep" as const,
        targetId,
        linkToProjects: overwrite || linkExisting.has(key),
      }];
    }
    return [key, { operation: "create" as const, targetId }];
  }));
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

function discoverTargetFoldSources(): TargetFoldSource[] {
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
function validateStagedExport(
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

function validateFoldSourceConnections(master: MasterManifest): void {
  if (![4, 5, 6].includes(master.schemaVersion)) return;
  if ((master.schemaVersion === 4 && !isMasterManifestV4(master)) ||
      (master.schemaVersion === 5 && !isMasterManifestV5(master)) ||
      (master.schemaVersion === 6 && !isMasterManifestV6(master))) {
    throw new Error(`invalid V${master.schemaVersion} Fold source connection section`);
  }
  const sourceProjectIds = new Set(master.projects!.map((project) => project.sourceId));
  for (const connection of master.foldSourceConnections!) {
    if (!sourceProjectIds.has(connection.sourceProjectId)) {
      throw new Error(`Fold source connection project is missing: ${connection.sourceProjectId}`);
    }
    if (!isFoldProjectUuid(connection.foldProjectId) ||
        typeof connection.foldProjectSlug !== "string" || !connection.foldProjectSlug.trim() ||
        typeof connection.sourceName !== "string" || !connection.sourceName.trim() ||
        !Number.isSafeInteger(connection.priority)) {
      throw new Error(`invalid Fold source connection: ${connection.sourceProjectId}`);
    }
  }
}

function validateProjectLinkPolicies(master: MasterManifest, stagingDir: string): void {
  if (master.schemaVersion !== 5 && master.schemaVersion !== 6) return;
  if ((master.schemaVersion === 5 && !isMasterManifestV5(master)) ||
      (master.schemaVersion === 6 && !isMasterManifestV6(master))) {
    throw new Error(`invalid V${master.schemaVersion} project link policy section`);
  }
  const sourceProjectIds = new Set(master.projects!.map((project) => project.sourceId));
  const entityTypeByProjectType: Record<string, EntityType> = {
    agent: "agent",
    workspace: "workspace",
    memory: "memorySystem",
    job: "job",
    flow: "flow",
    scheduled_task: "scheduledTask",
    contact_list: "contactList",
  };
  const entityKeys = new Set(master.entities.map((entity) => `${entity.type}:${entity.id}`));
  const entitiesByKey = new Map(
    master.entities.map((entity) => [`${entity.type}:${entity.id}`, entity]),
  );
  const validAccess = (value: unknown) => value === "use" || value === "manage";
  for (const membership of master.memberships!) {
    if (!sourceProjectIds.has(membership.sourceProjectId) ||
        !validAccess(membership.access)) {
      throw new Error(`invalid project membership policy: ${membership.sourceEntityId}`);
    }
  }
  for (const link of master.globalLinks!) {
    const entityType = entityTypeByProjectType[link.entityType];
    const entity = entityType
      ? entitiesByKey.get(`${entityType}:${link.sourceEntityId}`)
      : undefined;
    if (!isManifestGlobalLinkEntityType(link.entityType) || !entityType ||
        !validAccess(link.access) ||
        !entityKeys.has(`${entityType}:${link.sourceEntityId}`) || !entity) {
      throw new Error(`invalid global link policy: ${link.sourceEntityId}`);
    }
    let metadata: Record<string, unknown>;
    try {
      const parsed = JSON.parse(
        readFileSync(safeStagingPath(stagingDir, entity.path), "utf-8"),
      ) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
      metadata = parsed as Record<string, unknown>;
    } catch {
      throw new Error(`invalid global link target: ${link.sourceEntityId}`);
    }
    if (
      (link.entityType === "workspace" &&
        (metadata.kind === "agent" ||
          (typeof metadata.agentId === "string" && metadata.agentId.trim() !== ""))) ||
      (link.entityType === "memory" &&
        (metadata.spaceKind !== "shared" || metadata.ownerAgentId != null))
    ) {
      throw new Error(`invalid global link target: ${link.sourceEntityId}`);
    }
  }
}

function validateProjectDefaultWorkspaces(master: MasterManifest, stagingDir: string): void {
  if (master.schemaVersion !== 6) return;
  if (!isMasterManifestV6(master)) {
    throw new Error("invalid V6 Project default Workspace section");
  }
  const entityByKey = new Map(
    master.entities.map((entity) => [`${entity.type}:${entity.id}`, entity]),
  );
  for (const project of master.projects) {
    const workspaceId = project.defaultWorkspaceSourceId;
    if (!workspaceId) continue;
    const entity = entityByKey.get(`workspace:${workspaceId}`);
    const membership = master.memberships.find((candidate) =>
      candidate.sourceProjectId === project.sourceId &&
      candidate.entityType === "workspace" &&
      candidate.sourceEntityId === workspaceId &&
      candidate.access === "manage"
    );
    if (!entity || !membership) {
      throw new Error(`invalid Project default Workspace: ${project.sourceId}`);
    }
    let metadata: Record<string, unknown>;
    try {
      const parsed = JSON.parse(
        readFileSync(safeStagingPath(stagingDir, entity.path), "utf-8"),
      ) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
      metadata = parsed as Record<string, unknown>;
    } catch {
      throw new Error(`invalid Project default Workspace: ${project.sourceId}`);
    }
    if (metadata.kind !== "workspace" ||
        (typeof metadata.agentId === "string" && metadata.agentId.trim() !== "")) {
      throw new Error(`invalid Project default Workspace: ${project.sourceId}`);
    }
  }
}

function validatePlannedGlobalLinkTargets(links: ImportPlan["globalLinks"]): void {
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

function validatePlannedProjectDefaultWorkspaceTargets(plan: ImportPlan): void {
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
function validateExistingProjectDefaultWorkspaceTargets(plan: ImportPlan): void {
  for (const projectDefault of plan.projectDefaultWorkspaces) {
    if (!getApplier("workspace").exists(projectDefault.targetWorkspaceId)) continue;
    if (!isStandaloneProjectWorkspaceId(projectDefault.targetWorkspaceId)) {
      throw new Error(
        `invalid existing Project default Workspace target: ${projectDefault.targetWorkspaceId}`,
      );
    }
  }
}

function hasValidLocalProjectDefault(projectId: string): boolean {
  const workspaceId = getProject(projectId)?.defaultWorkspaceId;
  if (!workspaceId || !getApplier("workspace").exists(workspaceId)) return false;
  return isStandaloneProjectWorkspaceId(workspaceId) &&
    getProjectLink(projectId, "workspace", workspaceId)?.access === "manage";
}

function validateV6ProjectDefaultWorkspacePlan(
  master: MasterManifestV2,
  plan: ImportPlan,
  projectInputs: Array<{ sourceId: string; targetId: string; create: boolean }>,
): void {
  if (master.schemaVersion !== 6) return;
  for (const projectInput of projectInputs) {
    const sourceProject = master.projects.find((candidate) =>
      candidate.sourceId === projectInput.sourceId
    );
    if (!sourceProject?.defaultWorkspaceSourceId) continue;
    const plannedDefault = plan.projectDefaultWorkspaces.find((candidate) =>
      candidate.sourceProjectId === projectInput.sourceId &&
      candidate.targetProjectId === projectInput.targetId
    );
    if (plannedDefault) continue;
    if (!projectInput.create && hasValidLocalProjectDefault(projectInput.targetId)) continue;
    throw new Error(
      `Project '${projectInput.sourceId}' requires a direct-manage default Workspace mapping`,
    );
  }
}

function validateResolutionProjectIds(resolution: ImportResolution): void {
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

async function provisionLegacyImportedProjectDefaults(
  projectInputs: Array<{ targetId: string; create: boolean }>,
  fsUndo: Array<() => void | Promise<void>>,
): Promise<void> {
  for (const projectInput of projectInputs) {
    if (!projectInput.create) continue;
    const canonicalPath = canonicalProjectWorkspacePath(projectInput.targetId);
    const pathExisted = existsSync(canonicalPath);
    const setup = await ensureProjectDefaultWorkspace(projectInput.targetId);
    if (setup.workspaceCreated && !pathExisted) {
      fsUndo.push(() => rm(setup.defaultWorkspace.localPath, { recursive: true, force: true }));
    }
  }
}

function validateProjectAvatarAssets(master: MasterManifest, stagingDir: string): void {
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

/** Resolve a manifest-supplied relative path and confirm it stays in `root`.
 *  Exported for tests (the zip-slip / path-containment guard). */
export function safeStagingPath(root: string, relPath: string): string {
  const resolvedRoot = resolve(root);
  const abs = resolve(resolvedRoot, relPath);
  if (abs !== resolvedRoot && !abs.startsWith(resolvedRoot + sep)) {
    throw new Error(`archive entry escapes staging dir: ${relPath}`);
  }
  return abs;
}

// ---------------------------------------------------------------------------
// Zip extraction helpers (yauzl-based)
// ---------------------------------------------------------------------------

function readMasterManifest(stagingDir: string): MasterManifest | null {
  // Prefer sidecar file.
  const sidecars = readdirSync(stagingDir).filter((f) =>
    f.endsWith(".master-manifest.json"),
  );
  if (sidecars.length > 0) {
    const raw = readFileSync(join(stagingDir, sidecars[0]), "utf-8");
    return JSON.parse(raw) as MasterManifest;
  }
  // Fall back to extracted manifest.json in the staging root (extracted
  // from part 1).
  const candidate = join(stagingDir, "manifest.json");
  if (existsSync(candidate)) {
    const raw = readFileSync(candidate, "utf-8");
    const parsed = JSON.parse(raw) as MasterManifest;
    if (isMasterManifest(parsed)) return parsed;
  }
  return null;
}

async function extractAllToDir(zipPath: string, destDir: string): Promise<void> {
  await new Promise<void>((resolveP, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (err, zipfile) => {
      if (err || !zipfile) return reject(err);
      zipfile.readEntry();
      zipfile.on("entry", (entry) => {
        // Zip-slip guard: reject any entry that would resolve outside destDir
        // (../ traversal, absolute paths, drive letters). Fail the whole import.
        let outPath: string;
        try {
          outPath = safeStagingPath(destDir, entry.fileName);
        } catch (guardErr) {
          zipfile.close();
          reject(guardErr);
          return;
        }
        if (/\/$/.test(entry.fileName)) {
          mkdirSync(outPath, { recursive: true });
          zipfile.readEntry();
          return;
        }
        zipfile.openReadStream(entry, (openErr, stream) => {
          if (openErr || !stream) return reject(openErr);
          mkdirSync(join(outPath, ".."), { recursive: true });
          const ws = createWriteStream(outPath);
          stream.pipe(ws);
          ws.on("close", () => zipfile.readEntry());
          ws.on("error", reject);
        });
      });
      zipfile.on("end", () => resolveP());
      zipfile.on("error", reject);
    });
  });
}

async function extractEntryToBuffer(
  zipPath: string,
  entryName: string,
): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (err, zipfile) => {
      if (err || !zipfile) return reject(err);
      let found: Buffer | null = null;
      zipfile.readEntry();
      zipfile.on("entry", (entry) => {
        if (entry.fileName !== entryName) {
          zipfile.readEntry();
          return;
        }
        zipfile.openReadStream(entry, (openErr, stream) => {
          if (openErr || !stream) return reject(openErr);
          const chunks: Buffer[] = [];
          stream.on("data", (c: Buffer) => chunks.push(c));
          stream.on("end", () => {
            found = Buffer.concat(chunks);
            zipfile.close();
          });
          stream.on("error", reject);
        });
      });
      zipfile.on("close", () => resolve(found));
      zipfile.on("error", reject);
    });
  });
}
