import { createSubsystemLogger } from "../../logging/subsystem.js";

const log = createSubsystemLogger("catalog-events");

/**
 * Model/provider CATALOGUE-changed signal. ONE sink, set by the gateway at boot
 * (wired to its broadcast). Emitted whenever the lists the model picker reads
 * could have changed:
 *   - the providers STORE changes (connect / set / delete / enable / reorder),
 *   - a discovery=true provider's live model list lands,
 *   - the model/provider caches are flushed (the models.flushCaches RPC + agent
 *     tool, i.e. SIGUSR2, or any other catalogue invalidation).
 *
 * so every connected UI refetches its model + provider lists WITHOUT a page
 * reload, regardless of which surface triggered the change (the add-provider
 * modal, the agent `providers` tool, the heal flow, or a second browser tab).
 *
 * The providers store + the in-memory catalogue caches are separate from
 * openclaw.json, so these changes emit no config.changed of their own; this sink
 * bridges them. The gateway wires it to a `config.changed` broadcast -- the event
 * the picker already listens for -- so no client change is needed. Unset sink =
 * log-only; the subsystem never depends on a listener being present (mirrors
 * routing/events.ts).
 */
type CatalogChangedSink = (reason: string) => void;

let sink: CatalogChangedSink | null = null;

export function setCatalogChangedSink(next: CatalogChangedSink | null): void {
  sink = next;
}

export function emitCatalogChanged(reason: string): void {
  try {
    sink?.(reason);
  } catch (err) {
    log.warn(`catalog-changed sink threw: ${err instanceof Error ? err.message : String(err)}`);
  }
}
