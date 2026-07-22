import { getMemorySystem } from "../memory-systems.js";
import { getFoldClient, type FoldProjectStats } from "./fold-client.js";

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
      if (!slug) return err("invalid_slug", "slug is required");

      const row = getMemorySystem(slug);
      if (!row) return err("not_found", `memory system not found: ${slug}`);
      if (!row.fold_project_id) {
        return err(
          "fold_project_id_missing",
          `Memory Space "${slug}" has no registered Fold project ID. Repair the binding first; do not guess from its slug or folder.`,
        );
      }

      const client = await getFoldClient();
      if (!client) return err("fold_not_configured", "Fold is not configured or its credential is unavailable.");

      let before: FoldProjectStats;
      try {
        before = await client.getProjectStats(row.fold_project_id);
      } catch (error) {
        return err(
          "fold_unavailable",
          error instanceof Error ? error.message : String(error),
          { fold_project_id: row.fold_project_id },
        );
      }

      if (params.confirm_full_rebuild !== true) {
        return err(
          "confirmation_required",
          `A full rebuild will reprocess ${before.total_memories} saved memories and may spend provider tokens. Ask the operator, then retry with confirm_full_rebuild:true.`,
          {
            fold_project_id: row.fold_project_id,
            total_memories: before.total_memories,
            total_vectors: before.total_vectors,
          },
        );
      }

      try {
        const rebuild = await client.reindexProject(row.fold_project_id, { force: true });
        if (rebuild.effective_force !== true) {
          const message = rebuild.effective_force === false
            ? `Fold returned an active normal rebuild for job ${rebuild.job_id}. Wait for it to finish, then request the full rebuild again.`
            : `Fold did not expose the mode for job ${rebuild.job_id}. Inspect that job before retrying; do not queue another rebuild while its mode is unknown.`;
          return err(
            rebuild.effective_force === false
              ? "force_reindex_not_effective"
              : "force_reindex_unverified",
            message,
            {
              fold_project_id: row.fold_project_id,
              job_id: rebuild.job_id,
              requested_force: true,
              effective_force: rebuild.effective_force,
              deduplicated: rebuild.deduplicated,
              before: {
                total_memories: before.total_memories,
                total_vectors: before.total_vectors,
              },
            },
          );
        }
        return ok({
          slug,
          fold_project_id: row.fold_project_id,
          job_id: rebuild.job_id,
          job_status: rebuild.status,
          requested_force: true,
          effective_force: true,
          deduplicated: rebuild.deduplicated,
          before: {
            total_memories: before.total_memories,
            total_vectors: before.total_vectors,
          },
          message: rebuild.message,
        });
      } catch (error) {
        return err(
          "fold_rebuild_failed",
          error instanceof Error ? error.message : String(error),
          { fold_project_id: row.fold_project_id },
        );
      }
    },
  };
}
