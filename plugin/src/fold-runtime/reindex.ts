import type {
  FoldClient,
  FoldProjectStats,
  FoldReindexResponse,
} from "easy/plugin-sdk/easy-fold";

export type FoldReindexActionResult = FoldReindexResponse & {
  before: {
    total_memories: number;
    total_vectors: number;
  };
};

export class FoldReindexActionError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "FoldReindexActionError";
    this.code = code;
    this.details = details;
  }
}

function scale(stats: FoldProjectStats): FoldReindexActionResult["before"] {
  return {
    total_memories: stats.total_memories,
    total_vectors: stats.total_vectors,
  };
}

/**
 * Queue an incremental index or a confirmed full re-index.
 *
 * The scale read and effective-force check are server-side guards shared by
 * every UI, RPC and agent entry point. A full re-index is never reported as
 * accepted when Fold has joined an existing non-force job.
 */
export async function reindexFoldProject(
  client: Pick<FoldClient, "getProjectStats" | "reindexProject">,
  projectId: string,
  options: { force?: boolean; confirmFullReindex?: boolean } = {},
): Promise<FoldReindexActionResult> {
  const stats = await client.getProjectStats(projectId);
  const before = scale(stats);
  const force = options.force === true;

  if (force && options.confirmFullReindex !== true) {
    throw new FoldReindexActionError(
      "confirmation_required",
      `A full re-index will analyse ${before.total_memories} memories again and may use provider tokens.`,
      { before },
    );
  }

  const reindex = await client.reindexProject(projectId, { force });
  if (force && reindex.effective_force !== true) {
    const verified = reindex.effective_force === false;
    throw new FoldReindexActionError(
      verified ? "force_reindex_not_effective" : "force_reindex_unverified",
      verified
        ? `Fold joined an active normal indexing job (${reindex.job_id}). Wait for it to finish, then request the full re-index again.`
        : `Fold did not confirm the mode of indexing job ${reindex.job_id}. Do not queue another full re-index until that job has been checked.`,
      {
        before,
        job_id: reindex.job_id,
        requested_force: true,
        effective_force: reindex.effective_force,
        deduplicated: reindex.deduplicated,
      },
    );
  }

  return { ...reindex, before };
}
