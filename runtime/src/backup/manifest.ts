// Manifest types and helpers for backup archives.
//
// Every zip part contains a manifest.json entry at the root. Part 1 carries
// the master manifest (full entity list + dependency graph). Subsequent parts
// carry a slim part manifest (export id, part number, file list, checksums).

import { knowledgeSearchModeOf, type KnowledgeSearchMode } from "../projects/knowledge-inheritance-rule.js";
import { parseKnowledgeItemId, parseKnowledgeItemType } from "../projects/knowledge-item-ref.js";
import { parseProjectSkillEntityId } from "../projects/skills-store.js";
import type { GlobalLinkEntityType, ProjectAvatar, ResourceAccessPolicy } from "../projects/store.js";
import { assertProjectId } from "../projects/store.js";
import type { ManifestSummaryV7, MasterManifestV7 } from "./full-contracts.js";

// Schema 7 (2026-09-30, full export and import): schema 6 plus the `instance`
// scope and entity and a readable `summary` (`MasterManifestV7` in
// `full-contracts.ts`). Every schema-6 section is unchanged, so every reader of
// schema 6 reads 7 too.
export const BACKUP_SCHEMA_VERSION = 7;
export const SUPPORTED_BACKUP_SCHEMA_VERSIONS = [1, 2, 3, 4, 5, 6, BACKUP_SCHEMA_VERSION] as const;

/** The most parts a backup may declare or name: 512 GB at the default part size. A restore's staging and a move's listing both hold a backup to it. */
export const MAX_BACKUP_PARTS = 1000;

/**
 * The most entries a backup holds across its parts. An export that would hold
 * more is refused before it writes a part, and a restore indexes no more: the
 * restore holds every entry's name and offsets in memory (about 130 MB at this
 * bound) while it reads the parts in place.
 */
export const MAX_ARCHIVE_ENTRIES = 500_000;

/**
 * `instance` selects every entity of every type, project member or not, global
 * types included, plus the singleton `instance` entity: a full backup.
 */
export type ExportScope =
  | { kind: "project"; projectId: string }
  | { kind: "projects"; projectIds: string[] }
  | { kind: "allProjects" }
  | { kind: "global" }
  | { kind: "instance" };

export type EntityType =
  | "agent"
  // "skill" = a SHARED custom skill (~/.1p/custom-skills). Bundled system
  // skills (~/.1p/skills, skill-data, skills-<role>) are NEVER exported;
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
  | "projects"
  // The singleton that carries every store no other packer carries (config,
  // small JSON stores, database snapshots, row dumps), as the census assigns
  // them (`census.ts`). Schema 7 and later; only the `instance` scope selects it.
  | "instance";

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
  /** The singleton `instance` entity; only the `instance` scope selects it. */
  instance?: "all";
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
  // Last on purpose: selection expansion follows this order, so the `instance`
  // entity is packed after every entity whose stores it must not repeat.
  instance: "instance",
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
   * job is no longer present in 1p.json) are skipped with a warning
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

/** Why a project's home Workspace came along, as the restore list shows it: by the project's name, never its id. */
export function homeWorkspaceReason(project: { sourceId: string; name: string }): string {
  return `The home Workspace of ${project.name.trim() || project.sourceId}`;
}

/** The reason a backup written before 2026-10-02 gave a project's home: the project's id. */
const LEGACY_HOME_REASON = /^Project default Workspace for (.+)$/;

/**
 * A dependency reason as the restore list shows it. A backup written before
 * the reason named the project gave its id; the project's name is taken from
 * the backup's own list of projects.
 */
export function readableDependencyReason(
  reason: string,
  projects: ReadonlyArray<{ sourceId: string; name: string }>,
): string {
  const legacy = LEGACY_HOME_REASON.exec(reason);
  const project = legacy ? projects.find((candidate) => candidate.sourceId === legacy[1]) : undefined;
  return project ? homeWorkspaceReason(project) : reason;
}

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
  /** Whether the project was pinned on the source instance; absent only in older backups. */
  isPinned?: boolean;
  /**
   * The project's parent, in this archive's source ids; null or absent at the
   * top level. Optional with no schema bump: an older importer ignores it and
   * lands a flat list. The importer keeps it only for a project it creates and
   * a parent this archive also carries (private-repo/1p/plans/projects/sections/07-project-parents.md C4).
   */
  parentSourceId?: string | null;
  /** Optional account pool IDs allowed for this project; absent allows only `defaultPoolId`, or Default Pool without one. */
  allowedPools?: string[];
  /** The project's allowed pools could not be read when it was backed up: a project created from it, and a full restore, keep that. */
  allowedPoolsUnreadable?: true;
  /** Optional default account pool ID for this project; absent uses the first of `allowedPools`, or Default Pool with no list. */
  defaultPoolId?: string;
};

/**
 * The project entity types an archive's project graph carries. `team` is a
 * project entity type of the runtime but not of the archive in this version:
 * a team's project links are left out of every export (`scope.ts`,
 * `isCarriedMembership`), and its rows travel only in a full backup's
 * `instance` part.
 */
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

/**
 * One project's knowledge-inheritance exception (private-repo/1p/plans/projects/sections/07-project-parents.md
 * C4), in this archive's source ids like `memberships`. For a Fold source the
 * item is the Fold project's durable UUID, the portable identity
 * `foldSourceConnections` use, because local source ids never travel. Optional
 * with no schema bump: an older importer ignores it and every project lands at
 * the defaults.
 */
export type ManifestKnowledgeSetting = {
  sourceProjectId: string;
  itemType: "memory" | "workspace" | "source";
  sourceItemId: string;
  passOn: boolean;
  inheritedAccess: "use" | "none" | null;
  /** `named`: searched only when a call names it; `auto`: searched automatically, said outright (a repository space). Absent: the item's default, as archives before it read. */
  searchMode?: KnowledgeSearchMode;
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
  /** Knowledge-inheritance exceptions; absent when there are none or the archive predates them. */
  knowledgeSettings?: ManifestKnowledgeSetting[];
  /**
   * The registry ids of the memories connected from an account whose places
   * the graph carries: a full backup only, beside their registry rows in the
   * `instance` part (`import-connected-memories.ts`). Absent when there are none.
   */
  connectedMemories?: string[];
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
  /** Project-aware schemas. V3 adds project skills; V4 Fold intent; V5 link policy; V6 Project Workspace defaults; V7 the `instance` scope and entity. */
  schemaVersion: 2 | 3 | 4 | 5 | 6 | 7;
  scope: ExportScope;
  projects: ManifestProject[];
  memberships: ManifestMembership[];
}

export interface MasterManifestV4 extends MasterManifestV2 {
  schemaVersion: 4;
  foldSourceConnections: ManifestFoldSourceConnection[];
}

export interface MasterManifestV5 extends MasterManifestV2 {
  schemaVersion: 5 | 6 | 7;
  memberships: ManifestMembershipV5[];
  foldSourceConnections: ManifestFoldSourceConnection[];
  globalLinks: ManifestGlobalLink[];
}

/** Schema 6 sections; schema 7 carries every one of them unchanged. */
export interface MasterManifestV6 extends MasterManifestV5 {
  schemaVersion: 6 | 7;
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
  } else if (manifest.scope.kind === "projects") {
    if (!Array.isArray(manifest.scope.projectIds) || manifest.scope.projectIds.length === 0) {
      throw new Error("invalid_project_id");
    }
    for (const projectId of manifest.scope.projectIds) {
      assertProjectId(projectId);
    }
  }
  const poolIdPattern = /^[a-z0-9][a-z0-9._-]{0,119}$/;
  for (const project of manifest.projects) {
    assertProjectId(project.sourceId);
    if (project.parentSourceId !== undefined && project.parentSourceId !== null) {
      assertProjectId(project.parentSourceId);
    }
    if (project.defaultPoolId !== undefined) {
      const poolId = typeof project.defaultPoolId === "string" ? project.defaultPoolId.trim().toLowerCase() : "";
      if (!poolId || !poolIdPattern.test(poolId)) {
        throw new Error("invalid project pool binding");
      }
    }
    if (project.allowedPoolsUnreadable !== undefined && project.allowedPoolsUnreadable !== true) {
      throw new Error("invalid project pool binding");
    }
    if (project.isPinned !== undefined && typeof project.isPinned !== "boolean") {
      throw new Error("invalid project pin flag");
    }
    if (project.allowedPools !== undefined) {
      if (
        !Array.isArray(project.allowedPools) ||
        project.allowedPools.some((id) => typeof id !== "string" || !poolIdPattern.test(id.trim().toLowerCase()))
      ) {
        throw new Error("invalid project pool binding");
      }
    }
  }
  for (const membership of manifest.memberships) {
    assertProjectId(membership.sourceProjectId);
  }
  for (const connection of manifest.foldSourceConnections ?? []) {
    assertProjectId(connection.sourceProjectId);
  }
  if (manifest.knowledgeSettings !== undefined && !Array.isArray(manifest.knowledgeSettings)) {
    throw new Error("invalid knowledge settings section");
  }
  for (const setting of manifest.knowledgeSettings ?? []) {
    assertProjectId(setting?.sourceProjectId);
    parseKnowledgeItemType(setting.itemType);
    parseKnowledgeItemId(setting.sourceItemId);
    if (typeof setting.passOn !== "boolean") {
      throw new Error("invalid knowledge setting");
    }
    if (setting.inheritedAccess !== null && setting.inheritedAccess !== "use" && setting.inheritedAccess !== "none") {
      throw new Error("invalid knowledge setting");
    }
    if (setting.searchMode !== undefined && knowledgeSearchModeOf(setting.searchMode) === null) {
      throw new Error("invalid knowledge setting");
    }
  }
  if (
    manifest.connectedMemories !== undefined &&
    (!Array.isArray(manifest.connectedMemories) ||
      manifest.connectedMemories.some((id) => typeof id !== "string" || !id.trim() || id.length > 200))
  ) {
    throw new Error("invalid connected memories section");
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
      manifest.schemaVersion === 6 ||
      manifest.schemaVersion === 7) &&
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
    (manifest.schemaVersion === 5 || manifest.schemaVersion === 6 || manifest.schemaVersion === 7) &&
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
    (manifest.schemaVersion === 6 || manifest.schemaVersion === 7) &&
    isMasterManifestV5(manifest) &&
    manifest.projects.every(
      (project) =>
        Object.prototype.hasOwnProperty.call(project, "defaultWorkspaceSourceId") &&
        (project.defaultWorkspaceSourceId === null ||
          (typeof project.defaultWorkspaceSourceId === "string" && project.defaultWorkspaceSourceId.trim() !== "")),
    )
  );
}

/** The readable summary schema 7 adds; the drop zone and the move listing read it without walking `entities`. */
export function isManifestSummary(value: unknown): value is ManifestSummaryV7 {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const summary = value as Record<string, unknown>;
  const counts = summary.counts;
  return (
    typeof summary.sourceRuntimeVersion === "string" &&
    (summary.sourceInstanceLabel === null || typeof summary.sourceInstanceLabel === "string") &&
    !!counts &&
    typeof counts === "object" &&
    !Array.isArray(counts) &&
    Object.values(counts).every((count) => Number.isSafeInteger(count) && (count as number) >= 0) &&
    Number.isSafeInteger(summary.restoredBytes) &&
    (summary.restoredBytes as number) >= 0 &&
    typeof summary.hasInstanceEntity === "boolean" &&
    typeof summary.includesSecrets === "boolean" &&
    typeof summary.encrypted === "boolean"
  );
}

/** Schema 7: every schema-6 section plus a valid `summary`. */
export function isMasterManifestV7(manifest: MasterManifest): manifest is MasterManifest & MasterManifestV7 {
  return (
    manifest.schemaVersion === 7 &&
    isMasterManifestV6(manifest) &&
    isManifestSummary((manifest as { summary?: unknown }).summary)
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
