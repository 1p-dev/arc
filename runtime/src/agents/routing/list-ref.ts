/**
 * The models a route names, for every reader in the runtime: an inline chain's
 * (an Auto pick's included), a named list's from the table, and none for a
 * role or a need, which the router answers from the catalogue and the
 * connected accounts on each call. The UI keeps its own copy across the wire
 * (ui/src/gateway/routingDisplay.ts).
 */

import type { ModelRoutingConfig, RoutingListRef } from "../../config/types.model-routing.js";

export function listRefModels(table: Pick<ModelRoutingConfig, "lists">, use: RoutingListRef | undefined): string[] {
  if (!use) {
    return [];
  }
  if ("models" in use) {
    return use.models ?? [];
  }
  if ("list" in use) {
    return table.lists?.[use.list]?.models ?? [];
  }
  return [];
}
