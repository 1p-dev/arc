// Split out of apply.ts (chunk 21). Bodies verbatim by line range.
//
// What every applier is handed and what every applier is.

import type { TurnOrigin } from "../sessions/message-origin.js";
import type { EntityTypeV7 } from "./full-contracts.js";
import type { StagedArchive } from "./import-archive.js";
import type { ManifestEntity } from "./manifest.js";
import type { RestoreHoldCollector } from "./restore-hold.js";

export type CollisionResolution = "overwrite" | "skip";

export interface ApplyContext {
  /**
   * Directory holding this entity's extracted files, at their archive paths.
   * The apply extracts each entity's files from the parts just before its
   * applier runs and removes them after (`import-run.ts`).
   */
  stagingDir: string;
  /** The staged parts, read in place; given only to an applier that sets `readsArchive`. */
  archive?: StagedArchive;
  /** Resolution chosen by the user for this entity id. */
  resolution: CollisionResolution;
  /** Whether secret fields were included in the export. */
  includeSecrets: boolean;
  /** True when this apply has no import plan (the oldest backup format, V1). */
  unplanned?: boolean;
  /** Immutable source-to-target identity map from the reviewed import plan. */
  entityIdMap?: Record<string, string>;
  /** Immutable source-to-target Project map from the reviewed import plan. */
  projectIdMap?: Record<string, string>;
  /** Target id for the entity currently being applied. */
  targetId?: string;
  /** The Workspace being applied comes without its agent (`PlannedEntity.ownerless`). */
  ownerless?: boolean;
  /** Which of its files an agent's pack writes here (`PlannedEntity.workspaceFiles`); absent, all of them. */
  workspaceFiles?: "definition" | "missing";
  /** A file that is already where one of the item's goes stays (`PlannedEntity.onlyMissing`). */
  onlyMissing?: boolean;
  /** The item's folder here, from the plan (`PlannedEntity.folder`). Absent in a full restore and without a plan. */
  folder?: string;
  /** Folders inside it that the item's files leave alone (`PlannedEntity.leaves`). */
  leaves?: readonly string[];
  /** Agents that stay as they are in the Workspace being applied (`PlannedEntity.agentsStay`). */
  agentsStay?: readonly string[];
  /** The agent is one of this instance's (`PlannedEntity.agentHere`). */
  agentHere?: boolean;
  /**
   * The keys (`<type>:<id>`, as in the archive) of every entity this apply
   * writes, so an applier can leave to another what that one restores whole:
   * in a full restore, an agent's card is the Main contact list's when the list
   * is restored too (`agent-card-pack.ts`). Absent when the caller does not say.
   */
  applying?: ReadonlySet<string>;
  /**
   * The caller holds the orchestration store's transaction this apply writes
   * in (the import orchestrator's BEGIN, `import-run.ts`). Said by the one who
   * opened it, never guessed from the connection, which the whole process
   * shares (review, 2026-10-27). Absent: nothing is open for this apply.
   */
  inTransaction?: boolean;
  /**
   * Filesystem undo closures, run in reverse by the import orchestrator if the
   * apply transaction fails. The SQLite transaction covers DB rows; these cover
   * file writes (which it can't). Optional: callers that don't need rollback
   * (e.g. unit tests) may omit it, and writes then happen without snapshots.
   */
  fsUndo?: Array<() => void | Promise<void>>;
  /** Cleanup closures, run after a successful commit (e.g. drop snapshots). */
  fsCleanup?: Array<() => void | Promise<void>>;
  /** The import being applied; the `instance` applier stages under it. */
  importId?: string;
  /**
   * Present only for a full restore: the appliers that can start something
   * (scheduled tasks, flow triggers) write it disabled and record it here, so
   * Go live enables exactly what was enabled at the source (restore-hold.ts).
   */
  hold?: RestoreHoldCollector;
  /**
   * The turn that approved this import (verified confirm card + calling run,
   * or password-reauthenticated owner connection on the Backups page). Absent
   * fails closed: imported automations receive no operator origin.
   */
  approvingTurn?: TurnOrigin;
  /** Acting user id on this Arc for the apply, when available. */
  actor?: string;
  /** True when this apply includes the `instance` part (a full restore). */
  isFullRestore?: boolean;
  /**
   * Participation dump coverage on a full restore whose `instance` bundle
   * carries a `session_operator_last` dump:
   * - `skip-all`: multi-person dump; `chatApplier` never writes transcript rows.
   * - `skip-keys`: single-person dump; `chatApplier` skips keys already in the
   *   dump (so no chat gets entries from both sources) and derives rows from the
   *   transcript only for chats missing from the table.
   */
  instanceOperatorParticipation?: { mode: "skip-all" } | { mode: "skip-keys"; coveredSessionKeys: ReadonlySet<string> };
}

export interface EntityApplier {
  /** The entity type it applies; the `instance` singleton's applier included. */
  readonly type: EntityTypeV7;
  /**
   * True when the applier streams its entries from `ctx.archive` itself, so
   * nothing is extracted for it first (the `instance` entity: gigabytes that
   * go straight to their own staging).
   */
  readonly readsArchive?: boolean;
  /** True if an entity with this id already exists in live state. */
  exists(id: string): boolean;
  /** Restore the entity from staging. Returns true on write, false on skip. */
  apply(entity: ManifestEntity, ctx: ApplyContext): Promise<boolean>;
}
