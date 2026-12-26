// Split out of import.ts (chunk 21). Bodies verbatim by line range.
//
// What a preview reports and what an apply is told to do.

import type { CollisionResolution } from "./apply.js";
import type { ImportChatKind, PreviewItemProblem } from "./full-contracts.js";
import type { EntityType, ManifestProject } from "./manifest.js";
import type { ImportPlan, ProjectMappingProposal } from "./planner.js";

export interface EntityDiff {
  type: EntityType;
  id: string;
  name: string;
  action: "new" | "collision" | "missing_dep";
  missing?: string[]; // for missing_dep
  /** Soft dependencies on deleted/unregistered agents absent from both archive and target. */
  orphanAgents?: string[];
  addedBy?: "selection" | "dependency";
  dependencyReason?: string;
  chatKind?: ImportChatKind;
  /** Explicit chat title read from `chat.json` at preview (`null` when untitled; never `firstText` or transcript lines). */
  chatTitle?: string | null;
  /** Source project id read from `chat.json` at preview. */
  projectId?: string;
  /** Declared schedule triggers in a flow's `FLOW.md` (`parseFlow`), counted at preview. */
  flowScheduleCount?: number;
  /** True when a job's bundle has `status === "active"` (switched off on a merge). */
  activeJob?: boolean;
  /** Explicit external delivery channel of a scheduled task (when announce delivery names a channel other than "last"). */
  deliveryChannel?: string;
  /** The backup's contact lists and flow providers a flow names by id in its files; absent when that could not be read. */
  namedIds?: string[];
  /** True when the backup holds no build of the flow. */
  neverBuilt?: true;
}

export interface ImportDiff {
  /** Entities the archive lists that cannot be restored, every one: they are not in `entities`, and no plan or apply touches them. */
  itemProblems: PreviewItemProblem[];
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
  /** Entity keys explicitly left out by `selection: { mode: "all", except }`. */
  exceptEntityKeys?: string[];
  /** Chat kinds to leave out (`cron`, `helper`, `user`); a left-out chat's child chats go with it. */
  exceptChatKinds?: ImportChatKind[];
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
