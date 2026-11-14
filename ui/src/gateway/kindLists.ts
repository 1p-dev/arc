import type { GatewayClient } from "@/gateway/client";

/**
 * The writes of a kind's page (the routing experience, section 05): a kind's
 * ORDER and one model's SWITCH are two separate writes, so a drag never marks
 * a row as allowed or blocked.
 *
 * - `routing.kind.order.set`: the rows used automatically, in the order the
 *   operator left them. It sets no switch.
 * - `routing.model.setSwitch`: one row's switch for the kind, "always" (used
 *   automatically even when its account is kept out), "never" (only when
 *   picked), or null (it follows its account again).
 * - `routing.kind.reset`: the kind's default order, its switches cleared.
 *
 * The runtime owns the lists: a page writes, then reads the answer back from
 * `models.purposes`.
 */

export type ListedKind =
  | "judgement"
  | "web-search"
  | "image-generation"
  | "image-description"
  | "video-description"
  | "pdf-reading"
  | "transcription"
  | "spoken-replies"
  | "embedding"
  | "live-voice";

/** A model's switch for one kind, as `routing.model.setSwitch` takes it. */
export type ModelSwitch = "always" | "never" | null;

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

type WriteOptions = { confirmRebuild?: true };

/** Save the order of the rows used automatically: row keys, first to last. Sets no switch. */
export async function setKindOrder(
  gateway: GatewayClient,
  kind: ListedKind,
  order: string[],
  options: WriteOptions = {},
): Promise<void> {
  const res = (await gateway.request("routing.kind.order.set", { kind, order, ...options })) as GatewayResponse;
  if (!res.ok) throw failure(res, "The order was not saved");
}

/** Set one row's switch for the kind. */
export async function setModelSwitch(
  gateway: GatewayClient,
  kind: ListedKind,
  modelKey: string,
  modelSwitch: ModelSwitch,
  options: WriteOptions = {},
): Promise<void> {
  const res = (await gateway.request("routing.model.setSwitch", {
    kind,
    modelKey,
    switch: modelSwitch,
    ...options,
  })) as GatewayResponse;
  if (!res.ok) throw failure(res, "The change was not saved");
}

/** Return a kind to its default order. */
export async function resetKindLists(gateway: GatewayClient, kind: ListedKind, options: WriteOptions = {}): Promise<void> {
  const res = (await gateway.request("routing.kind.reset", { kind, ...options })) as GatewayResponse;
  if (!res.ok) throw failure(res, "The order was not reset");
}
