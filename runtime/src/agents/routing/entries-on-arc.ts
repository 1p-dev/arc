/**
 * The routing entries a turn on Arc reads. An entry may be written for one coding harness (`[harness=claude]`), and its
 * model and account are meant for a chat there. Where the same list also has an entry for Arc or for any harness, a turn
 * on Arc reads only those, as a start on Arc does. A list written for other harnesses alone is read whole.
 *
 * It works on the entries as written, before they are compiled, so an entry left out has no say at all: not in who pays,
 * the effort, or whether a removed account stops the turn.
 */

import { CHAIN_ENTRY_NATIVE_HARNESS, splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import type { ModelRoutingConfig, RoutingListRef } from "../../config/types.model-routing.js";

/** The same array when nothing is left out. */
function entriesOnArc(models: string[]): string[] {
  const parsed = models.map((raw) => splitTrailingThinkingLevel(raw ?? ""));
  const forAnother = parsed.map(({ harness }) => harness !== undefined && harness !== CHAIN_ENTRY_NATIVE_HARNESS);
  const hasOwn = parsed.some((entry, index) => !forAnother[index] && entry.invalidThinking === undefined);
  return hasOwn && forAnother.includes(true) ? models.filter((_, index) => !forAnother[index]) : models;
}

/** The same ref when nothing is left out. */
export function listRefOnArc(use: RoutingListRef): RoutingListRef {
  if (!("models" in use) || !use.models) {
    return use;
  }
  const models = entriesOnArc(use.models);
  return models === use.models ? use : { ...use, models };
}

/** The same table when nothing is left out of any of its lists. */
export function routingTableOnArc(table: ModelRoutingConfig): ModelRoutingConfig {
  let changed = false;
  const noted = <T>(before: T, after: T): T => {
    changed ||= after !== before;
    return after;
  };
  const lists =
    table.lists &&
    Object.fromEntries(
      Object.entries(table.lists).map(([id, list]) => {
        const models = noted(list.models, entriesOnArc(list.models));
        return [id, models === list.models ? list : { ...list, models }];
      }),
    );
  const rules = table.rules?.map((rule) => {
    const use = noted(rule.use, listRefOnArc(rule.use));
    return use === rule.use ? rule : { ...rule, use };
  });
  const fallback = table.default && noted(table.default, listRefOnArc(table.default));
  return changed
    ? {
        ...table,
        ...(lists ? { lists } : {}),
        ...(rules ? { rules } : {}),
        ...(fallback ? { default: fallback } : {}),
      }
    : table;
}
