// Split out of pack.ts (chunk 21). Bodies verbatim by line range.
//
// The shapes every packer shares, and the tick that keeps a long pack from
// blocking the event loop.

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

export interface EntityPacker {
  readonly type: EntityType;
  /** Enumerate entities for this type. `"all"` returns everything. May be
   *  async (flows enumerate from disk). */
  list(
    selection: "all" | string[],
    context?: ListContext,
  ): ListedEntity[] | Promise<ListedEntity[]>;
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

