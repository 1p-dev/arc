// Manifest types and helpers for backup archives.
//
// Every zip part contains a manifest.json entry at the root. Part 1 carries
// the master manifest (full entity list + dependency graph). Subsequent parts
// carry a slim part manifest (export id, part number, file list, checksums).

import { parseProjectSkillEntityId } from "../projects/skills-store.js";
import type { GlobalLinkEntityType, ProjectAvatar, ResourceAccessPolicy } from "../projects/store.js";
import { assertProjectId } from "../projects/store.js";

export const BACKUP_SCHEMA_VERSION = 6;
export const SUPPORTED_BACKUP_SCHEMA_VERSIONS = [1, 2, 3, 4, 5, BACKUP_SCHEMA_VERSION] as const;

export type ExportScope = { kind: "project"; projectId: string } | { kind: "allProjects" } | { kind: "global" };

export type EntityType =
  | "agent"
  // "skill" = a SHARED custom skill (~/.openclaw/custom-skills). Bundled system
  // skills (~/.openclaw/skills, skill-data, skills-<role>) are NEVER exported;
  // only their operator refinements travel, as the "systemNote" type below.
  | "skill"
  // "projectSkill" = a project-owned skill or routed skill-data entry. The
  // manifest metadata records its source project so restore can map the
  // project before writing files into the target project library.
  | "projectSkill"
  // "systemNote" = a NOTES.md refinement for a bundled system skill. Since the
  // skill-notes two-home model (2026-07) these live in the shared custom-skills
  // home and normally travel with the "skill" entity; the type remains for
  // pre-migration exports, and applies restore into the shared home.
  | "systemNote"
  | "workspace"
  | "job"
  | "flow"
  | "flowProvider"
  | "memorySystem"
  | "scheduledTask"
  | "contactList"
  | "chat"
  // Legacy V1 logical snapshot. V2 never creates this entity.
  | "projects";

export interface Selection {
  agents?: "all" | string[];
  /** Shared custom skills. */
  skills?: "all" | string[];
  /** Skills owned by the selected project or projects. */
  projectSkills?: "all" | string[];
  /** NOTES.md refinements on bundled system skills. */
  systemNotes?: "all" | string[];
  workspaces?: "all" | string[];
  jobs?: "all" | string[];
  flows?: "all" | string[];
  flowProviders?: "all" | string[];
  memorySystems?: "all" | string[];
  scheduledTasks?: "all" | string[];
  contactLists?: "all" | string[];
  chats?: "all" | string[];
  /** @deprecated V1-only raw Projects snapshot. */
  projects?: "all" | string[];
}

/**
 * The single source of truth mapping each entity type to its `Selection` key.
 * deps.ts drives selection expansion from this (so a new type can't be silently
 * dropped) and validates that every key in an incoming selection is known.
 */
export const SELECTION_KEY_BY_TYPE = {
  agent: "agents",
  skill: "skills",
  projectSkill: "projectSkills",
  systemNote: "systemNotes",
  workspace: "workspaces",
  job: "jobs",
  flow: "flows",
  flowProvider: "flowProviders",
  memorySystem: "memorySystems",
  scheduledTask: "scheduledTasks",
  contactList: "contactLists",
  chat: "chats",
  projects: "projects",
} as const satisfies Record<EntityType, keyof Selection>;

export interface ExportFlags {
  includeDependencies: boolean;
  includeWorkspaceFiles: boolean;
  includeSecrets: boolean;
  /**
   * Include an agent's per-agent skills (`<workspace>/skills/`) in an agent
   * export. Separate from includeWorkspaceFiles so you can grab an agent's
   * unique skills without its whole working tree.
   */
  includeAgentSkills?: boolean;
  /**
   * When true, entities that fail to pack (e.g. an agent referenced by a
   * job is no longer present in openclaw.json) are skipped with a warning
   * instead of failing the whole export.
   */
  skipOnError?: boolean;
}

export interface ManifestEntity {
  type: EntityType;
  id: string;
  name: string;
  /** Path inside the zip where this entity's primary file lives. */
  path: string;
  /** SHA-256 of the primary file. */
  sha256: string;
  bytes: number;
  /** Dependency ids (type-prefixed: `agent:abc`, `skill:def`). */
  deps: string[];
  /** Which part number this entity's primary file lives in. */
  partNumber: number;
  /** Stable portable identity used when source ids need target-side rewriting. */
  logicalKey?: string;
  /** V2 records whether the entity was requested or closure-added. */
  addedBy?: "selection" | "dependency";
  dependencyReason?: string;
  /** Required for projectSkill entities written by schema v3. */
  projectSkill?: ManifestProjectSkill;
}

export type ManifestProjectSkill = {
  sourceProjectId: string;
  library: "skills" | "skill-data";
  visibility: "force" | "hint" | "search" | "routed";
};

export type ManifestProject = {
  sourceId: string;
  name: string;
  description: string | null;
  /**
   * Portable V6 reference to the Project's default Workspace entity. Import
   * resolves this through the reviewed Workspace id map; a source UUID is
   * never copied into the target Project row directly.
   */
  defaultWorkspaceSourceId?: string | null;
  avatar?: ProjectAvatar;
  avatarAsset?: {
    path: string;
    sha256: string;
    bytes: number;
  };
  /** Legacy field from the short-lived icon-only implementation. */
  icon?: string | null;
  isDefault: boolean;
};

export type ProjectEntityType = "agent" | "workspace" | "memory" | "job" | "flow" | "scheduled_task" | "contact_list";

export const MANIFEST_GLOBAL_LINK_ENTITY_TYPES = [
  "workspace",
  "memory",
] as const satisfies readonly GlobalLinkEntityType[];
export type ManifestGlobalLinkEntityType = GlobalLinkEntityType;

export function isManifestGlobalLinkEntityType(value: unknown): value is ManifestGlobalLinkEntityType {
  return typeof value === "string" && MANIFEST_GLOBAL_LINK_ENTITY_TYPES.includes(value as ManifestGlobalLinkEntityType);
}

export type ManifestMembership = {
  sourceProjectId: string;
  entityType: ProjectEntityType;
  sourceEntityId: string;
  /** Added in V5. Older archives default to `use` during planning. */
  access?: ResourceAccessPolicy;
};

export type ManifestMembershipV5 = Omit<ManifestMembership, "access"> & {
  access: ResourceAccessPolicy;
};

export type ManifestGlobalLink = {
  entityType: ManifestGlobalLinkEntityType;
  sourceEntityId: string;
  access: ResourceAccessPolicy;
};

/** Portable intent only. Local source ids and connection configuration never travel. */
export type ManifestFoldSourceConnection = {
  sourceProjectId: string;
  foldProjectId: string;
  foldProjectSlug: string;
  sourceName: string;
  priority: number;
};

export interface ManifestPart {
  partNumber: number;
  filename: string;
  sha256: string;
  bytes: number;
}

export interface MasterManifest {
  schemaVersion: number;
  exportId: string;
  partNumber: number;
  partCount: number;
  platformVersion: string;
  createdAt: string;
  createdBy: {
    device?: string;
    user?: string;
  };
  selection: Selection;
  flags: ExportFlags;
  /** Required on V2 archives. Absent only on legacy V1 archives. */
  scope?: ExportScope;
  projects?: ManifestProject[];
  memberships?: ManifestMembership[];
  /** Required on V4 and later archives; absent on V1-V3. */
  foldSourceConnections?: ManifestFoldSourceConnection[];
  /** Required on V5 and later archives; absent on V1-V4. */
  globalLinks?: ManifestGlobalLink[];
  entities: ManifestEntity[];
  parts: ManifestPart[];
  /**
   * Entities the export deliberately left out, and why. Additive and optional:
   * an older importer ignores it, and its absence means nothing was skipped.
   * An operator restoring this archive should be able to see that it is not a
   * complete picture without going back to the audit log of the instance that
   * produced it.
   */
  skipped?: Array<{ type: string; id: string; reason: string }>;
}

export interface MasterManifestV2 extends MasterManifest {
  /** Project-aware schemas. V3 adds project skills; V4 Fold intent; V5 link policy; V6 Project Workspace defaults. */
  schemaVersion: 2 | 3 | 4 | 5 | 6;
  scope: ExportScope;
  projects: ManifestProject[];
  memberships: ManifestMembership[];
}

export interface MasterManifestV4 extends MasterManifestV2 {
  schemaVersion: 4;
  foldSourceConnections: ManifestFoldSourceConnection[];
}

export interface MasterManifestV5 extends MasterManifestV2 {
  schemaVersion: 5 | 6;
  memberships: ManifestMembershipV5[];
  foldSourceConnections: ManifestFoldSourceConnection[];
  globalLinks: ManifestGlobalLink[];
}

export interface MasterManifestV6 extends MasterManifestV5 {
  schemaVersion: 6;
  projects: Array<ManifestProject & { defaultWorkspaceSourceId: string | null }>;
}

export interface PartManifest {
  schemaVersion: number;
  exportId: string;
  partNumber: number;
  partCount: number;
  /** File entries contained in this specific part (not the whole export). */
  files: Array<{
    path: string;
    sha256: string;
    bytes: number;
  }>;
}

export function isMasterManifest(manifest: MasterManifest | PartManifest): manifest is MasterManifest {
  return manifest.partNumber === 1 && "entities" in manifest;
}

export function isSupportedBackupSchemaVersion(value: number): boolean {
  return (SUPPORTED_BACKUP_SCHEMA_VERSIONS as readonly number[]).includes(value);
}

/** Reject path-like or otherwise non-canonical Project identities at the archive boundary. */
export function validateManifestProjectIds(manifest: MasterManifest): void {
  if (manifest.schemaVersion === 1) {
    return;
  }
  if (!isMasterManifestV2(manifest)) {
    throw new Error(`invalid V${manifest.schemaVersion} Project section`);
  }

  if (manifest.scope.kind === "project") {
    assertProjectId(manifest.scope.projectId);
  }
  for (const project of manifest.projects) {
    assertProjectId(project.sourceId);
  }
  for (const membership of manifest.memberships) {
    assertProjectId(membership.sourceProjectId);
  }
  for (const connection of manifest.foldSourceConnections ?? []) {
    assertProjectId(connection.sourceProjectId);
  }
  for (const entity of manifest.entities) {
    if (entity.type !== "projectSkill") {
      continue;
    }
    assertProjectId(parseProjectSkillEntityId(entity.id).projectId);
    if (entity.projectSkill) {
      assertProjectId(entity.projectSkill.sourceProjectId);
    }
  }
}

export function isFoldProjectUuid(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

export function isMasterManifestV2(manifest: MasterManifest): manifest is MasterManifestV2 {
  return (
    (manifest.schemaVersion === 2 ||
      manifest.schemaVersion === 3 ||
      manifest.schemaVersion === 4 ||
      manifest.schemaVersion === 5 ||
      manifest.schemaVersion === 6) &&
    manifest.scope !== undefined &&
    Array.isArray(manifest.projects) &&
    Array.isArray(manifest.memberships)
  );
}

export function isMasterManifestV4(manifest: MasterManifest): manifest is MasterManifestV4 {
  return manifest.schemaVersion === 4 && isMasterManifestV2(manifest) && Array.isArray(manifest.foldSourceConnections);
}

export function isMasterManifestV5(manifest: MasterManifest): manifest is MasterManifestV5 {
  return (
    (manifest.schemaVersion === 5 || manifest.schemaVersion === 6) &&
    isMasterManifestV2(manifest) &&
    Array.isArray(manifest.foldSourceConnections) &&
    Array.isArray(manifest.globalLinks) &&
    manifest.globalLinks.every(
      (link) =>
        link !== null &&
        typeof link === "object" &&
        isManifestGlobalLinkEntityType(link.entityType) &&
        typeof link.sourceEntityId === "string" &&
        link.sourceEntityId.trim() !== "" &&
        (link.access === "use" || link.access === "manage"),
    )
  );
}

export function isMasterManifestV6(manifest: MasterManifest): manifest is MasterManifestV6 {
  return (
    manifest.schemaVersion === 6 &&
    isMasterManifestV5(manifest) &&
    manifest.projects.every(
      (project) =>
        Object.prototype.hasOwnProperty.call(project, "defaultWorkspaceSourceId") &&
        (project.defaultWorkspaceSourceId === null ||
          (typeof project.defaultWorkspaceSourceId === "string" && project.defaultWorkspaceSourceId.trim() !== "")),
    )
  );
}

/** Compose a dep id (`agent:xyz`). */
export function depId(type: EntityType, id: string): string {
  return `${type}:${id}`;
}

/** Parse a dep id back into (type, id). Returns null if malformed. */
export function parseDepId(dep: string): { type: EntityType; id: string } | null {
  const idx = dep.indexOf(":");
  if (idx <= 0) {
    return null;
  }
  const type = dep.slice(0, idx) as EntityType;
  const id = dep.slice(idx + 1);
  if (!id) {
    return null;
  }
  return { type, id };
}
