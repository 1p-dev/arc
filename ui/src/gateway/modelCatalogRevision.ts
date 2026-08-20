let revision = 0;

/** Retained invalidation token for the shared model/provider catalogue.
 * Unlike a live event listener, this survives periods where no picker is mounted. */
export function markModelCatalogChanged(): void {
  revision += 1;
}

export function getModelCatalogRevision(): number {
  return revision;
}

/**
 * Does this `routing.event` invalidate the shared model snapshot?
 *
 * `models.list` carries two fields derived from the ROUTING store rather than
 * the catalogue -- `routed` (#181) and `availability` (ruling 23) -- so a
 * routing change moves the payload without touching config. Only table-shaped
 * events count: `route.resolved` fires per message, and treating it as a
 * catalogue change would refetch the ~120 KB list on every turn. The routing
 * page's own listener excludes it for exactly that reason.
 */
export function routingEventInvalidatesModelCatalog(event: unknown): boolean {
  const type = (event as { type?: string } | undefined)?.type;
  return type === "route.table_updated" || type === "route.model_unavailable";
}
