// Whether an id is one the catalogue names for a provider.
//
// Its own module, importing only the catalogue holder, so the model-key
// derivation (a leaf that the routing store and gateway methods import) can ask
// it without pulling in the curated-models readers.
import { type CatalogueSnapshot, currentCatalogue } from "./catalogue-holder.js";

/** Per catalogue in hand: each provider's ids, lower case. Rebuilt when the catalogue is replaced. */
const idsBySnapshot = new WeakMap<CatalogueSnapshot, Map<string, ReadonlySet<string>>>();

function idsOf(snapshot: CatalogueSnapshot): Map<string, ReadonlySet<string>> {
  let ids = idsBySnapshot.get(snapshot);
  if (!ids) {
    ids = new Map();
    for (const entry of snapshot.providers) {
      const names = new Set<string>();
      for (const row of [...entry.models, ...entry.disabled]) {
        names.add(row.id.toLowerCase());
        for (const other of row.otherIds ?? []) {
          names.add(other.toLowerCase());
        }
      }
      for (const key of Object.keys(entry.superseded)) {
        names.add(key.toLowerCase());
      }
      ids.set(entry.id, names);
    }
    idsBySnapshot.set(snapshot, ids);
  }
  return ids;
}

/**
 * True when `id` is one of the ids the catalogue in hand names for `provider`:
 * a current or paused row's id or other id, or a superseded key. Case is
 * ignored, as the schema's uniqueness rules ignore it.
 */
export function isCatalogueModelIdOf(provider: string, id: string): boolean {
  const providerId = provider.trim().toLowerCase();
  const lower = id.trim().toLowerCase();
  if (!providerId || !lower) {
    return false;
  }
  return idsOf(currentCatalogue()).get(providerId)?.has(lower) ?? false;
}
