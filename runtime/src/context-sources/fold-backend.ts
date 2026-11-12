/**
 * Bundled Fold as a source backend: the Fold server's search and file read
 * for one project, with its hits put into the seam's shape.
 */

import type { GateRunOptions } from "../infra/request-gate.js";
import type { FoldClient, FoldSearchResult } from "../knowledge/fold-client.js";
import type { SourceBackend, SourceHit, SourceHitSection, SourceSearchParams } from "./source-backend.js";

/** What the backend needs of a Fold client. */
export type FoldBackendClient = Pick<FoldClient, "search" | "readFile">;

function sectionFromFoldResult(section: FoldSearchResult): SourceHitSection {
  return {
    ...(section.title ? { title: section.title } : {}),
    ...(section.line_start != null ? { lineStart: section.line_start } : {}),
    ...(section.line_end != null ? { lineEnd: section.line_end } : {}),
    score: section.combined_score ?? section.score,
    // A grouped section's snippet is cut around the match, so it wins over
    // the section's full content; the best hit below reads the other way.
    text: section.snippet || section.content || "",
  };
}

export function hitFromFoldResult(result: FoldSearchResult): SourceHit {
  const filePath = typeof result.metadata?.file_path === "string" ? result.metadata.file_path : "";
  return {
    ...(filePath ? { filePath } : {}),
    ...(result.title ? { title: result.title } : {}),
    text: result.content || result.snippet || "",
    score: result.combined_score ?? result.score,
    ...(result.line_start != null ? { lineStart: result.line_start } : {}),
    ...(result.line_end != null ? { lineEnd: result.line_end } : {}),
    ...(result.created_at ? { createdAt: result.created_at } : {}),
    ...(result.source ? { origin: result.source } : {}),
    // Absent on servers older than Fold 0.5.24.
    sections: (result.related_sections ?? []).map(sectionFromFoldResult),
  };
}

/** `projectRef` is the durable project id when the source has one, else its slug. */
export function createFoldBackend(client: FoldBackendClient, projectRef: string): SourceBackend {
  return {
    kind: "fold",
    capabilities: { dateFilter: true },
    async search(params: SourceSearchParams, gate?: GateRunOptions): Promise<SourceHit[]> {
      const { results } = await client.search(projectRef, params, gate);
      return results.map(hitFromFoldResult);
    },
    async readFile(filePath: string): Promise<string | null> {
      try {
        return await client.readFile(projectRef, filePath);
      } catch (error) {
        // The client reports a missing file as a failure whose message
        // carries the status; every other failure is the caller's to report.
        if (/\(404\)/.test(error instanceof Error ? error.message : String(error))) {
          return null;
        }
        throw error;
      }
    },
  };
}
