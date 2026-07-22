let revision = 0;

/** Retained invalidation token for the shared model/provider catalogue.
 * Unlike a live event listener, this survives periods where no picker is mounted. */
export function markModelCatalogChanged(): void {
  revision += 1;
}

export function getModelCatalogRevision(): number {
  return revision;
}
