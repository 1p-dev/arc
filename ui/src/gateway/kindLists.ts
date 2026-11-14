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
  | "spoken-replies";

type GatewayResponse = { ok: boolean; error?: { message?: string } };

function failure(res: GatewayResponse, fallback: string): Error {
  return new Error(res.error?.message ?? fallback);
}

/** Save both lists: row keys, in the order the operator left them. */
export async function setKindLists(
  gateway: GatewayClient,
  kind: ListedKind,
  lists: { routable: string[]; notRoutable: string[] },
): Promise<void> {
  const res = (await gateway.request("routing.kind.set", { kind, ...lists })) as GatewayResponse;
  if (!res.ok) throw failure(res, "The lists were not saved");
}

/** Return a kind to its default order. */
export async function resetKindLists(gateway: GatewayClient, kind: ListedKind): Promise<void> {
  const res = (await gateway.request("routing.kind.reset", { kind })) as GatewayResponse;
  if (!res.ok) throw failure(res, "The order was not reset");
}
