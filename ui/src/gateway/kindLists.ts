import type { GatewayClient } from "@/gateway/client";
import { askedAccountsParam, type CoveredAccount } from "@/lib/coveredAccounts";

/**
 * The writes of a kind's page (the routing experience, section 05): a kind's
 * ORDER and one model's SWITCH are two separate writes, so a drag never marks
 * a row as allowed or blocked.
 *
 * - `routing.kind.order.set`: the rows used automatically, in the order the
 *   operator left them. It sets no switch.
 * - `routing.model.setSwitch`: one row's switch for the kind, "always" (used
 *   automatically even when its account is kept out), "never" (only when
 *   picked), "off" (turned off for the kind: it serves nothing there, picked or
 *   not), or null (it follows its account again).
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
  | "live-voice"
  // A call's own lists (voice routing phase 3): Listening on calls and Realtime.
  | "call-listening"
  | "realtime";

/** A model's switch for one kind, as `routing.model.setSwitch` takes it. */
export type ModelSwitch = "always" | "never" | "off" | null;

type GatewayResponse = {
  ok: boolean;
  error?: { message?: string };
};

function failure(res: GatewayResponse, fallback: string): Error {
  return new Error(res.error?.message ?? fallback);
}

/** Save the order of the rows used automatically: row keys, first to last. Sets no switch. */
export async function setKindOrder(gateway: GatewayClient, kind: ListedKind, order: string[]): Promise<void> {
  const res = (await gateway.request("routing.kind.order.set", { kind, order })) as GatewayResponse;
  if (!res.ok) throw failure(res, "The order was not saved");
}

/** Set one row's switch for the kind. `asked`: the accounts the question was about (`accountsToAsk`). */
export async function setModelSwitch(
  gateway: GatewayClient,
  kind: ListedKind,
  modelKey: string,
  modelSwitch: ModelSwitch,
  asked?: readonly CoveredAccount[],
): Promise<void> {
  const res = (await gateway.request("routing.model.setSwitch", {
    kind,
    modelKey,
    switch: modelSwitch,
    ...askedAccountsParam(asked),
  })) as GatewayResponse;
  if (!res.ok) throw failure(res, "The change was not saved");
}

/** Return a kind to its default order. */
export async function resetKindLists(gateway: GatewayClient, kind: ListedKind): Promise<void> {
  const res = (await gateway.request("routing.kind.reset", { kind })) as GatewayResponse;
  if (!res.ok) throw failure(res, "The order was not reset");
}
