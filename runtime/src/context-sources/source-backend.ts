/**
 * The seam between a Fold source and the service that answers for it.
 *
 * Two services speak for a `fold:<slug>` source: the Fold server an instance
 * runs beside itself, and Fold Spaces (Fold Enterprise). They answer the same
 * questions with different wire shapes, so search and read ask a
 * `SourceBackend` and never a client. A source stays `type: "fold"` and keeps
 * its `fold:<slug>` reference whichever backend it has, because that
 * reference is what an agent passes to the read action; only the calls to the
 * service differ (operator, 2026-11-12).
 *
 * The seam covers what both backends do. Bundled Fold's own management (jobs,
 * provider setup, the admin pages) stays on `FoldClient` and is not pulled
 * behind it.
 */

import type { GateRunOptions } from "../infra/request-gate.js";

export const SOURCE_BACKEND_KINDS = ["fold", "fold-spaces"] as const;
export type SourceBackendKind = (typeof SOURCE_BACKEND_KINDS)[number];

/** Another span of the same file that matched, grouped under the best hit. */
export type SourceHitSection = {
  title?: string;
  lineStart?: number;
  lineEnd?: number;
  score: number;
  /** The span's own text, empty when the backend sent none. */
  text: string;
};

/** One search hit, in the shape the context search maps to a result row. */
export type SourceHit = {
  /** Path inside the source. Absent for a memory that is not a file. */
  filePath?: string;
  title?: string;
  /** The matched text, empty when the backend sent only a title. */
  text: string;
  /** The score the backend ranks by. Comparable only within one source. */
  score: number;
  lineStart?: number;
  lineEnd?: number;
  createdAt?: string;
  /** Where the memory came from, as the backend names it. */
  origin?: string;
  sections: SourceHitSection[];
};

export type SourceSearchParams = {
  query: string;
  limit: number;
  /** RFC 3339 bounds on when the memory was created. */
  after?: string;
  before?: string;
};

/** What a backend can do, read by the callers so that none of them tests
 *  the backend's name. A capability a backend lacks is reported to the
 *  caller as a reason, never skipped quietly. */
export type SourceBackendCapabilities = {
  /** Whether a search can be bounded by when a memory was created. */
  dateFilter: boolean;
};

export type SourceBackend = {
  kind: SourceBackendKind;
  capabilities: SourceBackendCapabilities;
  search(params: SourceSearchParams, gate?: GateRunOptions): Promise<SourceHit[]>;
  /** The file's text, or null when the source holds no file at that path.
   *  Any other failure throws. */
  readFile(filePath: string): Promise<string | null>;
};

/** Which backend a source's stored config names. Rows written before Fold
 *  Spaces existed carry no `backend` and are bundled Fold's. */
export function sourceBackendKind(source: { config: unknown }): SourceBackendKind {
  const backend =
    source.config && typeof source.config === "object" ? (source.config as { backend?: unknown }).backend : undefined;
  return backend === "fold-spaces" ? "fold-spaces" : "fold";
}
