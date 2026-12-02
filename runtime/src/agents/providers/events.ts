import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

const log = createSubsystemLogger("catalog-events");
const CATALOG_CHANGE_GENERATION_KEY = Symbol.for("player-one.providers.catalog-generation");
const catalogChangeState = resolveGlobalSingleton<{ generation: number }>(CATALOG_CHANGE_GENERATION_KEY, () => ({
  generation: 0,
}));

/**
 * Model/provider CATALOGUE-changed signal. ONE sink, set by the runtime at boot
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
 * 1p.json, so these changes emit no config.changed of their own; this sink
 * bridges them. The runtime wires it to a `config.changed` broadcast -- the event
 * the picker already listens for -- so no client change is needed. Unset sink =
 * log-only; the subsystem never depends on a listener being present (mirrors
 * routing/events.ts).
 */
type CatalogChangedSink = (reason: string) => void;

let sink: CatalogChangedSink | null = null;

export function setCatalogChangedSink(next: CatalogChangedSink | null): void {
  sink = next;
}

/** Monotonic counter bumped on every `emitCatalogChanged()` across module graphs. */
export function getCatalogChangeGeneration(): number {
  return catalogChangeState.generation;
}

export function emitCatalogChanged(reason: string): void {
  catalogChangeState.generation += 1;
  try {
    sink?.(reason);
  } catch (err) {
    log.warn(`catalog-changed sink threw: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * A discovery=true provider REFUSED the stored credential (401/403). Same one-
 * sink shape as the catalogue signal above: the runtime wires it at boot to a
 * `connection-status` system entry on the main session, and an unset sink is
 * log-only so this subsystem never depends on a listener being present.
 *
 * Emitted ONCE per refusal episode by the discovery cache -- the moment the
 * back-off arms -- not once per attempt. A refused key does not fix itself, so
 * the operator needs one card naming the account, not a warning line every
 * thirty seconds (shakedown F4).
 */
export type ProviderCredentialRefusedEvent = {
  /** Providers-store row id, e.g. `moonshot-kimi-api`. */
  providerId: string;
  /** Auth profile whose key was sent, when one was resolved, e.g. `moonshot-kimi-api:default`. */
  profileId?: string;
  /** HTTP status the endpoint answered. */
  status: number;
};

type ProviderCredentialRefusedSink = (event: ProviderCredentialRefusedEvent) => void;

let credentialRefusedSink: ProviderCredentialRefusedSink | null = null;

export function setProviderCredentialRefusedSink(next: ProviderCredentialRefusedSink | null): void {
  credentialRefusedSink = next;
}

export function emitProviderCredentialRefused(event: ProviderCredentialRefusedEvent): void {
  try {
    credentialRefusedSink?.(event);
  } catch (err) {
    log.warn(`provider-credential-refused sink threw: ${err instanceof Error ? err.message : String(err)}`);
  }
}
