import type { RoutingMove, RoutingRow } from "@/components/routing-list/types";
import type { ModelSwitch } from "@/gateway/kindLists";
import type { PurposeListRow } from "@/gateway/modelPurposesApi";
import { billingCanCost } from "@/lib/billingPhrase";
import { accountsToAsk } from "@/lib/coveredAccounts";
import { rowBilling } from "./kind-rows";

/**
 * What a move on a kind's page writes (the routing experience, section 05: the
 * order and a model's switch are two writes).
 *
 * - A drag inside the upper list writes the ORDER and no switch.
 * - A row moved down across the line writes its switch, "never".
 * - A row moved up across the line writes its switch: none at all when only the
 *   operator's block kept it down (null, it follows its account again), else
 *   "always". Then the order, so it lands where it was put. A row that can add
 *   to a bill asks first, whichever account's billing the row shows.
 * - The lower list has no order of its own: a move inside it writes nothing.
 */
export type KindWrite =
  | { write: "none" }
  | { write: "order"; order: string[] }
  | { write: "switch"; key: string; modelSwitch: ModelSwitch; order?: string[]; asks: boolean };

export function writeForMove(move: RoutingMove, next: readonly RoutingRow[], row: PurposeListRow): KindWrite {
  const order = next.filter((entry) => entry.place === "routable").map((entry) => entry.id);
  if (move.kind === "reorder") {
    return move.to.place === "routable" ? { write: "order", order } : { write: "none" };
  }
  if (move.to.place === "notRoutable") {
    return { write: "switch", key: row.key, modelSwitch: "never", asks: false };
  }
  const modelSwitch = row.decidedBy === "blocked" ? null : "always";
  return {
    write: "switch",
    key: row.key,
    modelSwitch,
    order,
    asks: billingCanCost(rowBilling(row)) || accountsToAsk(modelSwitch, row) !== undefined,
  };
}
