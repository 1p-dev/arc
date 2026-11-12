/**
 * Fold Spaces as a source backend: one space's search and file read, with
 * its hits put into the seam's shape.
 */

import type { GateRunOptions } from "../infra/request-gate.js";
import type { FoldSpacesClient } from "../knowledge/fold-spaces/client.js";
import { FOLD_SPACES_MAX_SEARCH_LIMIT, isFoldSpaceId, type FoldSpacesHit } from "../knowledge/fold-spaces/wire.js";
import { SEARCH_FILE_MAX_BYTES } from "../search/read-limits.js";
import type { SourceBackend, SourceHit, SourceSearchParams } from "./source-backend.js";

/** What a Fold Space's source row stores. The token is not here: the row
 *  names a vault item, as a manually added Fold source does. */
export type FoldSpaceSourceConfig = {
  backend: "fold-spaces";
  /** The `fold:<slug>` an agent names the source by. */
  slug: string;
  space: string;
  /** Fold's query part, which answers search and reads. */
  queryUrl: string;
  credentialRef?: unknown;
};

/** The row's config when it is a usable Fold Space's, else null. */
export function foldSpaceSourceConfig(config: unknown): FoldSpaceSourceConfig | null {
  if (!config || typeof config !== "object") {
    return null;
  }
  const row = config as Record<string, unknown>;
  if (row.backend !== "fold-spaces" || !isFoldSpaceId(row.space) || typeof row.queryUrl !== "string") {
    return null;
  }
  let url: URL;
  try {
    url = new URL(row.queryUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return null;
  }
  return {
    backend: "fold-spaces",
    slug: typeof row.slug === "string" && row.slug.trim() ? row.slug.trim() : row.space,
    space: row.space,
    queryUrl: row.queryUrl,
    ...(row.credentialRef === undefined ? {} : { credentialRef: row.credentialRef }),
  };
}

export function hitFromFoldSpacesHit(hit: FoldSpacesHit): SourceHit {
  return {
    filePath: hit.path,
    ...(hit.title ? { title: hit.title } : {}),
    text: hit.summary,
    score: hit.score,
    lineStart: hit.lineStart,
    lineEnd: hit.lineEnd,
    ...(hit.created ? { createdAt: hit.created } : {}),
    sections: hit.related.map((section) => ({
      ...(section.title ? { title: section.title } : {}),
      lineStart: section.lineStart,
      lineEnd: section.lineEnd,
      score: section.score,
      text: section.summary,
    })),
  };
}

export function createFoldSpacesBackend(client: FoldSpacesClient, space: string): SourceBackend {
  return {
    kind: "fold-spaces",
    capabilities: { dateFilter: false },
    async search(params: SourceSearchParams, gate?: GateRunOptions): Promise<SourceHit[]> {
      // Fold Spaces refuses a limit outside 1 to 20, so the caller's is held to it.
      const limit = Math.min(Math.max(Math.trunc(params.limit), 1), FOLD_SPACES_MAX_SEARCH_LIMIT);
      const { results } = await client.search(space, { query: params.query, limit }, gate);
      return results.map(hitFromFoldSpacesHit);
    },
    readFile(filePath: string): Promise<string | null> {
      return client.readFile(space, filePath, SEARCH_FILE_MAX_BYTES);
    },
  };
}
