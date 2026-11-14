import type { ListedKind, KindStoredLists } from "./kind-resolver.js";
import { readKindLists, readOperatorIgnoredModelKeys, readRoutingTable } from "./store.js";

/**
 * What a kind's row builder reads besides the rows (routable model lists plan,
 * phase 5): what the operator placed in the kind's lists, the operator's
 * provider order and the models the operator ignored. A caller hands these in
 * as values, so a test, a page and a call all ask the resolver the same
 * question; production reads the routing store.
 */
export type KindSources = {
  stored: () => KindStoredLists;
  providerOrder: () => readonly string[];
  ignored: () => ReadonlySet<string>;
};

export function productionKindSources(kind: ListedKind): KindSources {
  return {
    stored: () => readKindLists(kind),
    providerOrder: () => {
      try {
        return readRoutingTable().providerOrder ?? [];
      } catch {
        // No routing store (embedded and test contexts): no operator order.
        return [];
      }
    },
    ignored: readOperatorIgnoredModelKeys,
  };
}

/** A stored key as `provider` and `model`, or undefined when it has no model part. */
export function splitKindKey(key: string): { provider: string; model: string } | undefined {
  const slash = key.indexOf("/");
  return slash > 0 && slash < key.length - 1
    ? { provider: key.slice(0, slash), model: key.slice(slash + 1) }
    : undefined;
}
