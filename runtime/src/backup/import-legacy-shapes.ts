// Old archive shapes this importer still accepts (chunk 21; the handover R2
// recorded when it parked the boot-time normalizers).
//
// These are the DISCRETE readers for master-manifest schema versions 4, 5, 6
// and 7: the sections each version added, and what has to be true of them before
// an apply may touch live state. They are import-only -- they run when an
// archive is imported and at no other time.
//
// They are NOT deletable on a fleet-version floor, which is what makes them a
// different class from a boot-time normalizer. An archive is an external
// input: a five-month-old export is as valid an input tomorrow as it was the
// day it was written, and the floor that would retire these is an ARCHIVE
// format floor, which nothing has declared.
//
// R2's note named `import-export/legacy-shapes/` as the home. The chunk landed
// wholly in `runtime/src/backup/`, so this is a sibling of the importer
// rather than a second top-level directory holding one file; the name is what
// that note was really asking for. Bodies verbatim by line range.
//
// The `schemaVersion` branching INSIDE previewImport and applyImport is not
// here: it is interleaved with the work rather than separable, and extracting
// it is a refactor rather than a split. It stays in import-run.ts.

import { existsSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { canonicalProjectWorkspacePath, ensureProjectDefaultWorkspace } from "../projects/setup.js";
import { getProject, getProjectLink } from "../projects/store.js";
import { isStandaloneProjectWorkspaceId } from "../projects/workspace-scope.js";
import { getApplier } from "./apply.js";
import { safeStagingPath } from "./import-archive.js";
import {
  isFoldProjectUuid,
  isManifestGlobalLinkEntityType,
  isMasterManifestV4,
  isMasterManifestV5,
  isMasterManifestV6,
  isMasterManifestV7,
  type EntityType,
  type MasterManifest,
  type MasterManifestV2,
} from "./manifest.js";
import type { ImportPlan } from "./planner.js";

// Schema 7 is schema 6 plus the `instance` scope and entity and a `summary`:
// each check below that reads a schema-6 section reads it on 7 too, and the
// V7 guard it uses also proves the summary, so an archive claiming 7 without
// one is refused at the first of them.
export function validateFoldSourceConnections(master: MasterManifest): void {
  if (![4, 5, 6, 7].includes(master.schemaVersion)) {
    return;
  }
  if (
    (master.schemaVersion === 4 && !isMasterManifestV4(master)) ||
    (master.schemaVersion === 5 && !isMasterManifestV5(master)) ||
    (master.schemaVersion === 6 && !isMasterManifestV6(master)) ||
    (master.schemaVersion === 7 && !isMasterManifestV7(master))
  ) {
    throw new Error(`invalid V${master.schemaVersion} Fold source connection section`);
  }
  const sourceProjectIds = new Set(master.projects!.map((project) => project.sourceId));
  for (const connection of master.foldSourceConnections!) {
    if (!sourceProjectIds.has(connection.sourceProjectId)) {
      throw new Error(`Fold source connection project is missing: ${connection.sourceProjectId}`);
    }
    if (
      !isFoldProjectUuid(connection.foldProjectId) ||
      typeof connection.foldProjectSlug !== "string" ||
      !connection.foldProjectSlug.trim() ||
      typeof connection.sourceName !== "string" ||
      !connection.sourceName.trim() ||
      !Number.isSafeInteger(connection.priority)
    ) {
      throw new Error(`invalid Fold source connection: ${connection.sourceProjectId}`);
    }
  }
}

export function validateProjectLinkPolicies(master: MasterManifest, stagingDir: string): void {
  if (master.schemaVersion !== 5 && master.schemaVersion !== 6 && master.schemaVersion !== 7) {
    return;
  }
  if (
    (master.schemaVersion === 5 && !isMasterManifestV5(master)) ||
    (master.schemaVersion === 6 && !isMasterManifestV6(master)) ||
    (master.schemaVersion === 7 && !isMasterManifestV7(master))
  ) {
    throw new Error(`invalid V${master.schemaVersion} project link policy section`);
  }
  const sourceProjectIds = new Set(master.projects!.map((project) => project.sourceId));
  // The archive's project entity types; `team` is not one (teams travel only in
  // a full backup's `instance` part, without their project links).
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
  const entitiesByKey = new Map(master.entities.map((entity) => [`${entity.type}:${entity.id}`, entity]));
  const validAccess = (value: unknown) => value === "use" || value === "manage";
  for (const membership of master.memberships!) {
    if (!sourceProjectIds.has(membership.sourceProjectId) || !validAccess(membership.access)) {
      throw new Error(`invalid project membership policy: ${membership.sourceEntityId}`);
    }
  }
  for (const link of master.globalLinks!) {
    const entityType = entityTypeByProjectType[link.entityType];
    const entity = entityType ? entitiesByKey.get(`${entityType}:${link.sourceEntityId}`) : undefined;
    if (
      !isManifestGlobalLinkEntityType(link.entityType) ||
      !entityType ||
      !validAccess(link.access) ||
      !entityKeys.has(`${entityType}:${link.sourceEntityId}`) ||
      !entity
    ) {
      throw new Error(`invalid global link policy: ${link.sourceEntityId}`);
    }
    let metadata: Record<string, unknown>;
    try {
      const parsed = JSON.parse(readFileSync(safeStagingPath(stagingDir, entity.path), "utf-8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error();
      }
      metadata = parsed as Record<string, unknown>;
    } catch {
      throw new Error(`invalid global link target: ${link.sourceEntityId}`);
    }
    if (
      (link.entityType === "workspace" &&
        (metadata.kind === "agent" || (typeof metadata.agentId === "string" && metadata.agentId.trim() !== ""))) ||
      (link.entityType === "memory" && (metadata.spaceKind !== "shared" || metadata.ownerAgentId != null))
    ) {
      throw new Error(`invalid global link target: ${link.sourceEntityId}`);
    }
  }
}

export function validateProjectDefaultWorkspaces(master: MasterManifest, stagingDir: string): void {
  if (master.schemaVersion !== 6 && master.schemaVersion !== 7) {
    return;
  }
  if (!isMasterManifestV6(master)) {
    throw new Error(`invalid V${master.schemaVersion} Project default Workspace section`);
  }
  const entityByKey = new Map(master.entities.map((entity) => [`${entity.type}:${entity.id}`, entity]));
  for (const project of master.projects) {
    const workspaceId = project.defaultWorkspaceSourceId;
    if (!workspaceId) {
      continue;
    }
    // A project's home is part of the project graph, so a broken one stops the
    // whole preview, which shows this reason: it names the project and why.
    const refusal = (why: string): Error =>
      new Error(
        `The project ‘${projectLabel(project)}’ can't be restored: ${why}. Make a new backup on the old instance and restore that.`,
      );
    const entity = entityByKey.get(`workspace:${workspaceId}`);
    const membership = master.memberships.find(
      (candidate) =>
        candidate.sourceProjectId === project.sourceId &&
        candidate.entityType === "workspace" &&
        candidate.sourceEntityId === workspaceId &&
        candidate.access === "manage",
    );
    if (!entity || !membership) {
      throw refusal("the backup does not hold its home Workspace as one the project manages");
    }
    let metadata: Record<string, unknown>;
    try {
      const parsed = JSON.parse(readFileSync(safeStagingPath(stagingDir, entity.path), "utf-8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("not an object");
      }
      metadata = parsed as Record<string, unknown>;
    } catch {
      throw refusal("its home Workspace's file is missing or damaged in the backup");
    }
    if (metadata.kind !== "workspace" || (typeof metadata.agentId === "string" && metadata.agentId.trim() !== "")) {
      throw refusal("its home Workspace in the backup is not a standalone Workspace, which a project's home must be");
    }
  }
}

/** A project's name as an error message shows it: from the archive, so cut short and kept to one line. */
function projectLabel(project: { name?: unknown; sourceId: string }): string {
  const name = typeof project.name === "string" ? project.name.replace(/\s+/g, " ").trim() : "";
  return (name || project.sourceId).slice(0, 120);
}

export function hasValidLocalProjectDefault(projectId: string): boolean {
  const workspaceId = getProject(projectId)?.defaultWorkspaceId;
  if (!workspaceId || !getApplier("workspace").exists(workspaceId)) {
    return false;
  }
  return (
    isStandaloneProjectWorkspaceId(workspaceId) &&
    getProjectLink(projectId, "workspace", workspaceId)?.access === "manage"
  );
}

export function validateV6ProjectDefaultWorkspacePlan(
  master: MasterManifestV2,
  plan: ImportPlan,
  projectInputs: Array<{ sourceId: string; targetId: string; create: boolean }>,
): void {
  if (master.schemaVersion !== 6 && master.schemaVersion !== 7) {
    return;
  }
  for (const projectInput of projectInputs) {
    const sourceProject = master.projects.find((candidate) => candidate.sourceId === projectInput.sourceId);
    if (!sourceProject?.defaultWorkspaceSourceId) {
      continue;
    }
    const plannedDefault = plan.projectDefaultWorkspaces.find(
      (candidate) =>
        candidate.sourceProjectId === projectInput.sourceId && candidate.targetProjectId === projectInput.targetId,
    );
    if (plannedDefault) {
      continue;
    }
    if (!projectInput.create && hasValidLocalProjectDefault(projectInput.targetId)) {
      continue;
    }
    throw new Error(`Project '${projectInput.sourceId}' requires a direct-manage default Workspace mapping`);
  }
}

export async function provisionLegacyImportedProjectDefaults(
  projectInputs: Array<{ targetId: string; create: boolean }>,
  fsUndo: Array<() => void | Promise<void>>,
): Promise<void> {
  for (const projectInput of projectInputs) {
    if (!projectInput.create) {
      continue;
    }
    const canonicalPath = canonicalProjectWorkspacePath(projectInput.targetId);
    const pathExisted = existsSync(canonicalPath);
    const setup = await ensureProjectDefaultWorkspace(projectInput.targetId);
    if (setup.workspaceCreated && !pathExisted) {
      fsUndo.push(() => rm(setup.defaultWorkspace.localPath, { recursive: true, force: true }));
    }
  }
}
