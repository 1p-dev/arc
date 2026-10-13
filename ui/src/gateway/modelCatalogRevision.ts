/**
 * The one place that says "what a chat's model and effort choice is made of
 * may have changed". Every input the composer's model and effort picker reads
 * hangs off this token:
 *
 * - the connected-models list (`models.list` + `onboard.status`, with the
 *   routing-derived `routed` and `availability` stamps),
 * - the single-model lookups (`models.get`, which carry `configuredEffort` and
 *   the effort levels),
 * - the routed and default model with their levels (`routing.test`, read by
 *   `ChatModelContext`),
 * - the open chat's own settings (`chat.activity`: its pin, its resolved
 *   effort and where that came from, the route's per-entry levels).
 *
 * `wireModelChoiceEvents` below decides which gateway events bump it
 * (reconnect, `config.changed`, a cooldown starting or ending, a routing-table
 * change; gateway/store.ts wires it to the live client once), and each of the
 * readers above subscribes here instead of keeping its own list of gateway
 * events. Before this, three copies of that list had drifted apart: the
 * routing filter differed between the store and the chat context, cooldowns
 * bumped nothing, and the single-model cache was never invalidated.
 *
 * It is a retained counter as well as a signal: a reader that mounts after a
 * change compares revisions and refetches, so a change made while every picker
 * was unmounted is not lost (2026-07-22).
 */
let revision = 0;
const listeners = new Set<() => void>();

/** Bump the revision and tell every subscribed reader. */
export function markModelCatalogChanged(): void {
  revision += 1;
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // One reader's failure must not stop the others refreshing.
    }
  }
}

export function getModelCatalogRevision(): number {
  return revision;
}

/** Run `listener` after every bump. Returns the unsubscribe. */
export function subscribeModelCatalogRevision(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Does this `routing.event` change what a chat's model choice is made of?
 *
 * Table-shaped events only: a rule or chain edit (`route.table_updated`), a
 * rule pruned with the thing it named (`route.rule_pruned`), and a model
 * quarantined or released (`route.model_unavailable`). They move the routed
 * and default model, their levels, and `models.list`'s routing-derived fields
 * (`routed` for #181, `availability` for ruling 23).
 *
 * Not counted: `route.resolved` fires per message, and treating it as a change
 * would refetch the ~120 KB model list on every turn (the runtime no longer
 * broadcasts it, but the guard stays); `route.activated` and
 * `route.deactivated` are scoped to one session's own activation, which none of
 * these readers resolve; the warnings (`capability_warning`, `compile_problem`,
 * `migration_failed`, `quarantine_fail_open`) change nothing that resolves.
 */
export function routingEventInvalidatesModelCatalog(event: unknown): boolean {
  const type = (event as { type?: string } | undefined)?.type;
  return (
    type === "route.table_updated" ||
    type === "route.rule_pruned" ||
    type === "route.model_unavailable"
  );
}

/** The two calls of the gateway client this module needs, so a test can drive
 *  it with a fake. */
export interface ModelChoiceEventSource {
  on(event: string, handler: (payload: unknown) => void): () => void;
  onStatus(handler: (status: string) => void): () => void;
}

/**
 * Bump the revision on every gateway event that can move a chat's model or
 * effort choice:
 *
 * - a (re)connect: anything may have changed while the socket was down;
 * - `config.changed`: providers and accounts added, removed, enabled or
 *   disabled (the `catalog:` reasons), a catalogue refresh, Admin effort
 *   defaults, model routing config;
 * - `routing.event` of the table-shaped kinds (above): a rule or chain edit, a
 *   model ignored, quarantined or released;
 * - `cooldowns.changed`: an account cooling down or coming back moves
 *   `models.list`'s `availability` stamp and what routing resolves to (before
 *   this, nothing bumped on it, so a new cooldown was missing from the picker
 *   even after reopening it).
 *
 * Called once for the live client in gateway/store.ts, after the store's own
 * `config.changed` handler, so the provider projections are already refreshed
 * when the readers refetch. Returns the unsubscribe.
 */
export function wireModelChoiceEvents(client: ModelChoiceEventSource): () => void {
  const offs = [
    client.onStatus((status) => {
      if (status === "connected") markModelCatalogChanged();
    }),
    client.on("config.changed", () => markModelCatalogChanged()),
    client.on("routing.event", (event) => {
      if (routingEventInvalidatesModelCatalog(event)) markModelCatalogChanged();
    }),
    client.on("cooldowns.changed", () => markModelCatalogChanged()),
  ];
  return () => {
    for (const off of offs) off();
  };
}
