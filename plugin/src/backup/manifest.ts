// Manifest types and helpers for backup archives.
//
// Every zip part contains a manifest.json entry at the root. Part 1 carries
// the master manifest (full entity list + dependency graph). Subsequent parts
// carry a slim part manifest (export id, part number, file list, checksums).

export const BACKUP_SCHEMA_VERSION = 1;

export type EntityType =
  | "agent"
  // "skill" = a SHARED custom skill (~/.openclaw/custom-skills). Bundled system
  // skills (~/.openclaw/skills, skill-data, skills-<role>) are NEVER exported;
  // only their operator refinements travel, as the "systemNote" type below.
  | "skill"
  // "systemNote" = a NOTES.md refinement for a bundled system skill. Since the
  // skill-notes two-home model (2026-07) these live in the shared custom-skills
  // home and normally travel with the "skill" entity; the type remains for
  // pre-migration exports, and applies restore into the shared home.
  | "systemNote"
  | "workspace"
  | "job"
  | "flow"
  | "flowProvider"
  // One logical snapshot of the Projects-owned tables in easy.db.
  | "projects";

export interface Selection {
  agents?: "all" | string[];
  /** Shared custom skills. */
  skills?: "all" | string[];
  /** NOTES.md refinements on bundled system skills. */
  systemNotes?: "all" | string[];
  workspaces?: "all" | string[];
  jobs?: "all" | string[];
  flows?: "all" | string[];
  flowProviders?: "all" | string[];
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
  systemNote: "systemNotes",
  workspace: "workspaces",
  job: "jobs",
  flow: "flows",
  flowProvider: "flowProviders",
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
}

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
  entities: ManifestEntity[];
  parts: ManifestPart[];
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

export function isMasterManifest(
  manifest: MasterManifest | PartManifest,
): manifest is MasterManifest {
  return manifest.partNumber === 1 && "entities" in manifest;
}

/** Compose a dep id (`agent:xyz`). */
export function depId(type: EntityType, id: string): string {
  return `${type}:${id}`;
}

/** Parse a dep id back into (type, id). Returns null if malformed. */
export function parseDepId(
  dep: string,
): { type: EntityType; id: string } | null {
  const idx = dep.indexOf(":");
  if (idx <= 0) return null;
  const type = dep.slice(0, idx) as EntityType;
  const id = dep.slice(idx + 1);
  if (!id) return null;
  return { type, id };
}
