// Split out of apply.ts (chunk 21). Bodies verbatim by line range.
//
// What every applier is handed and what every applier is.

import type { EntityType, ManifestEntity } from "./manifest.js";

export type CollisionResolution = "overwrite" | "skip";

export interface ApplyContext {
  /** Directory containing the extracted zip contents (merged from all parts). */
  stagingDir: string;
  /** Resolution chosen by the user for this entity id. */
  resolution: CollisionResolution;
  /** Whether secret fields were included in the export. */
  includeSecrets: boolean;
  /** Immutable source-to-target identity map from the reviewed import plan. */
  entityIdMap?: Record<string, string>;
  /** Immutable source-to-target Project map from the reviewed import plan. */
  projectIdMap?: Record<string, string>;
  /** Target id for the entity currently being applied. */
  targetId?: string;
  /**
   * Filesystem undo closures, run in reverse by the import orchestrator if the
   * apply transaction fails. The SQLite transaction covers DB rows; these cover
   * file writes (which it can't). Optional: callers that don't need rollback
   * (e.g. unit tests) may omit it, and writes then happen without snapshots.
   */
  fsUndo?: Array<() => void | Promise<void>>;
  /** Cleanup closures, run after a successful commit (e.g. drop snapshots). */
  fsCleanup?: Array<() => void | Promise<void>>;
}

export interface EntityApplier {
  readonly type: EntityType;
  /** True if an entity with this id already exists in live state. */
  exists(id: string): boolean;
  /** Restore the entity from staging. Returns true on write, false on skip. */
  apply(entity: ManifestEntity, ctx: ApplyContext): Promise<boolean>;
}

