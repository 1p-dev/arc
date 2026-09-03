import { getFoldClient } from "./fold-client.js";
import { readFoldJob, type FoldJobReading } from "./fold-job-status.js";
import { FoldReindexActionError, reindexFoldProject } from "./fold-runtime/reindex.js";
import { getMemorySystem } from "./memory-systems.js";

/**
 * What became of the job the rebuild just queued, in fold#41's terms: a
 * PAUSED job is Fold holding the work for a provider outage and resuming it
 * itself, not a failure and not something to queue again (#681); a completed
 * pass carries the files it could not index. Best-effort -- the rebuild was
 * queued whether or not this read succeeds, and the answer must say so.
 */
async function readQueuedJob(
  client: { getJob: (jobId: string) => Promise<unknown> },
  jobId: string | null | undefined,
): Promise<FoldJobReading | null> {
  if (!jobId) {
    return null;
  }
  try {
    const info = await client.getJob(jobId);
    return info ? readFoldJob(info as Parameters<typeof readFoldJob>[0]) : null;
  } catch {
    return null;
  }
}

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}

function err(code: string, message: string, data: Record<string, unknown> = {}) {
  return { status: "error", error: code, message, ...data };
}

/**
 * Full Memory Space index repair.
 *
 * This is deliberately separate from memory_system_attach_fold. Binding
 * repair proves identity and root ownership; it cannot repair an incomplete
 * vector index when unchanged notes are hash-skipped. A full rebuild is
 * expensive, so this tool requires explicit confirmation and reports both the
 * requested and effective job mode.
 */
export function createMemorySystemRebuildFoldTool() {
  return {
    name: "memory_system_rebuild_fold",
    label: "Rebuild Memory Space Recall",
    description:
      "Queue a confirmed FULL Fold rebuild for one registered Memory Space when saved-note and vector counts disagree or recall remains incomplete after binding repair. Resolves ONLY the Memory Space registry's immutable fold_project_id; it never guesses from a similar slug or parent folder. Before calling, read memory_system_get and obtain the operator's approval for the token cost. Set confirm_full_rebuild:true only after that approval. The result reports requested_force, effective_force and deduplicated. A force request that Fold silently maps to an active normal job is returned as an error; wait for that job to finish, then retry. Fold downtime is not a reason to keep the user in the reduced update site: retry within the update recovery window, then record a partial follow-up.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["slug", "confirm_full_rebuild"],
      properties: {
        slug: {
          type: "string",
          description: "Registered Memory Space slug from memory_system_list.",
        },
        confirm_full_rebuild: {
          type: "boolean",
          description:
            "Must be true only after the operator approves reprocessing every saved note and the resulting provider token cost.",
        },
      },
    } as const,
    async execute(_id: string, params: Record<string, unknown>) {
      const slug = typeof params.slug === "string" ? params.slug.trim() : "";
      if (!slug) {
        return err("invalid_slug", "slug is required");
      }

      const row = getMemorySystem(slug);
      if (!row) {
        return err("not_found", `memory system not found: ${slug}`);
      }
      if (!row.fold_project_id) {
        return err(
          "fold_project_id_missing",
          `Memory Space "${slug}" has no registered Fold project ID. Repair the binding first; do not guess from its slug or folder.`,
        );
      }

      const client = await getFoldClient();
      if (!client) {
        return err("fold_not_configured", "Fold is not configured or its credential is unavailable.");
      }

      try {
        const rebuild = await reindexFoldProject(client, row.fold_project_id, {
          force: true,
          confirmFullReindex: params.confirm_full_rebuild === true,
        });
        return ok({
          slug,
          fold_project_id: row.fold_project_id,
          job_id: rebuild.job_id,
          job_status: rebuild.status,
          job: await readQueuedJob(client, rebuild.job_id),
          requested_force: true,
          effective_force: true,
          deduplicated: rebuild.deduplicated,
          before: rebuild.before,
          message: rebuild.message,
        });
      } catch (error) {
        if (error instanceof FoldReindexActionError) {
          const before = error.details.before as { total_memories: number; total_vectors: number } | undefined;
          return err(error.code, error.message, {
            fold_project_id: row.fold_project_id,
            ...error.details,
            ...(before
              ? {
                  total_memories: before.total_memories,
                  total_vectors: before.total_vectors,
                }
              : {}),
          });
        }
        return err("fold_unavailable", "Fold could not start the full re-index.", {
          fold_project_id: row.fold_project_id,
        });
      }
    },
  };
}
