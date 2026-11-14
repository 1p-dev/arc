import type { GatewayClient } from "@/gateway/client";

/**
 * The two lists of a kind that is not chat (routable model lists plan, phase
 * 4), written to the routing store by `routing.kind.set` and
 * `routing.kind.reset`. The runtime owns the order: a page writes the rows it
 * shows, whole, and reads the answer back from `models.purposes`.
 */

export type ListedKind =
  | "judgement"
  | "web-search"
  | "image-generation"
  | "image-description"
  | "video-description"
  | "transcription"
  | "spoken-replies"
  | "embedding"
  | "live-voice";

type GatewayResponse = {
  ok: boolean;
  error?: { message?: string; details?: { reason?: string; indexes?: unknown } };
};

/** What an index is built on, as the runtime names it (memory's own provider id, the model's id). */
export type EmbeddingModelRef = { provider: string; model: string };

/** An index the new first embedding model would leave on another model: the agent, what it is built on, and what it would be rebuilt on. */
export type EmbeddingIndexAtStake = { agentId: string; built: EmbeddingModelRef | null; wants: EmbeddingModelRef | null };

/**
 * The runtime refused the write until the operator confirms a rebuild: moving
 * another row to the top of the embeddings list rebuilds the memory index on
 * it, bills the provider, and leaves memory search blind until it finishes
 * (the bound kinds, phase 7). Asking is the page's job; sending the same write
 * again with `confirmRebuild` is the confirmation.
 */
export class KindListsNeedConfirmation extends Error {
  constructor(
    message: string,
    readonly indexes: EmbeddingIndexAtStake[],
  ) {
    super(message);
    this.name = "KindListsNeedConfirmation";
  }
}

function failure(res: GatewayResponse, fallback: string): Error {
  if (res.error?.details?.reason === "embedding_rebuild_needs_confirmation") {
    const indexes = Array.isArray(res.error.details.indexes) ? (res.error.details.indexes as EmbeddingIndexAtStake[]) : [];
    return new KindListsNeedConfirmation(res.error.message ?? fallback, indexes);
  }
  return new Error(res.error?.message ?? fallback);
}

/** Save both lists: row keys, in the order the operator left them. */
export async function setKindLists(
  gateway: GatewayClient,
  kind: ListedKind,
  lists: { routable: string[]; notRoutable: string[] },
  options: { confirmRebuild?: true } = {},
): Promise<void> {
  const res = (await gateway.request("routing.kind.set", { kind, ...lists, ...options })) as GatewayResponse;
  if (!res.ok) throw failure(res, "The lists were not saved");
}

/** Return a kind to its default order. */
export async function resetKindLists(
  gateway: GatewayClient,
  kind: ListedKind,
  options: { confirmRebuild?: true } = {},
): Promise<void> {
  const res = (await gateway.request("routing.kind.reset", { kind, ...options })) as GatewayResponse;
  if (!res.ok) throw failure(res, "The order was not reset");
}
