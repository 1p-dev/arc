// Split out of pack.ts (chunk 21). Bodies verbatim by line range.
//
// The shapes every packer shares, and the tick that keeps a long pack from
// blocking the event loop.

import type { Page, PageRequest } from "./full-contracts.js";
import type { EntityType, ManifestEntity } from "./manifest.js";

/**
 * An entity that has nothing to pack.
 *
 * Distinct from a packer failing: there is no error here, the entity is simply
 * empty, and an export that aborts over one is refusing to back up an instance
 * because of a directory nobody has put a file in. The export loop always skips
 * these and records them, whatever `skipOnError` says -- a flag about tolerating
 * FAILURES should not decide whether an empty artefact is fatal.
 */
export class EmptyEntityError extends Error {
  constructor(
    readonly entityType: EntityType,
    readonly entityId: string,
    message: string,
  ) {
    super(message);
    this.name = "EmptyEntityError";
  }
}

/**
 * An entity the export cannot carry in a form a restore could put back: a
 * Memory Space whose folder is not a registered Workspace has no Workspace to
 * be restored into. Left out and listed like an empty one, so one such Space
 * never fails a whole backup of everything else.
 */
export class UncarriableEntityError extends EmptyEntityError {
  constructor(entityType: EntityType, entityId: string, message: string) {
    super(entityType, entityId, message);
    this.name = "UncarriableEntityError";
  }
}
import type { ZipPartWriter } from "./zip-stream.js";

/** Yield control to the event loop so we don't block for seconds. */
export const yieldTick = () => new Promise<void>((r) => setImmediate(r));

export interface PackContext {
  writer: ZipPartWriter;
  includeWorkspaceFiles: boolean;
  includeSecrets: boolean;
  /** Include an agent's per-agent skills (`<workspace>/skills/`). */
  includeAgentSkills: boolean;
  /** Projects included by the export scope, for context-sensitive dependencies. */
  projectIds?: readonly string[];
}

export interface ListedEntity {
  id: string;
  name: string;
}

export interface ListContext {
  /** Projects included by the export scope, for project-owned entities. */
  projectIds?: readonly string[];
}

/** One page of a packer's candidates, as `backup.export.candidates` asks for it. */
export interface PackerPageRequest extends PageRequest {
  /** Case-insensitive search on name or id. */
  query?: string;
  /** Only these ids are candidates: the scope's project-graph eligibility. Absent means every listed id. */
  eligible?: ReadonlySet<string>;
}

/** What `count` counts within: the scope's projects and, when the scope has one, its eligible ids. */
export type CountContext = ListContext & { eligible?: ReadonlySet<string> };

export interface EntityPacker {
  readonly type: EntityType;
  /** Enumerate entities for this type. `"all"` returns everything. May be
   *  async (flows enumerate from disk). */
  list(selection: "all" | string[], context?: ListContext): ListedEntity[] | Promise<ListedEntity[]>;
  /** One page of `list("all")`, filtered, sorted by lowercased name then id, and cursor-paged. */
  listPage(request: PackerPageRequest, context?: ListContext): Page<ListedEntity> | Promise<Page<ListedEntity>>;
  /** How many ids `list("all")` holds within the context: the same number `listPage` reports as `total` with no query. */
  count(context?: CountContext): number | Promise<number>;
  /** Compute direct dependency ids for the given entity (type-prefixed). */
  deps(id: string, context?: ListContext): string[] | Promise<string[]>;
  /**
   * Write the entity's files into the zip via ctx.writer and return a
   * manifest entry for its primary file. Additional supporting files may
   * be written as separate entries; only the primary is indexed in the
   * manifest's entities[] list.
   */
  pack(id: string, ctx: PackContext): Promise<ManifestEntity>;
}
