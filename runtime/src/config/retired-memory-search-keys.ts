import { isValidAgentId } from "../routing/session-key.js";

/**
 * Memory search's own provider settings, retired on 2026-11-12 (plan
 * one-provider-connection, phase 1): a remote embedding provider embeds on its
 * provider's connection, so `memorySearch.remote.apiKey`, `.baseUrl` and
 * `.headers` are no longer read. The config schema is strict, so a stored
 * config that still carries one must lose it on load or the runtime would not
 * boot: the boot's legacy migration removes them from `1p.json`
 * (legacy.rules.ts, legacy.migrations.part-3.ts), and the agent-file readers
 * drop them from an agent's `agent.json` before validating it (agent-files.ts),
 * so an agent never goes missing over one. No value is copied anywhere and no
 * value is logged; a Vault item a reference pointed at stays in the Vault.
 *
 * The names of what was removed are what the re-add notice (phase 2) reads.
 */

/**
 * Where what a retired setting held lives now, for the boot's change log: a
 * remote provider's key and endpoint are its connection's, and a local
 * Ollama's host, key and headers are its own `models.providers.ollama` block.
 */
export const RETIRED_MEMORY_SEARCH_KEYS_NOTE =
  "a remote provider embeds on its connection (Providers page), and Ollama on models.providers.ollama";

/**
 * `memorySearch.fallback`, retired with the bound embeddings kind (routable
 * model lists plan, phase 7): a second provider that rebuilt the whole index
 * on its own model when indexing failed is the failover that plan rules out,
 * since a model that changes under an index blinds its search. A stored config
 * that still holds it loses it on load, and no value is read or logged.
 */
export const RETIRED_MEMORY_SEARCH_FALLBACK_NOTE =
  "an index never changes model by itself, and the embedding model is chosen on Admin > Embedding Models";

/** The retired keys under `memorySearch.remote`. */
export const RETIRED_MEMORY_SEARCH_REMOTE_KEYS = ["apiKey", "baseUrl", "headers"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** The retired keys a `memorySearch` block carries, by name. */
export function retiredMemorySearchKeysIn(memorySearch: unknown): string[] {
  const remote = isRecord(memorySearch) ? memorySearch.remote : undefined;
  if (!isRecord(remote)) {
    return [];
  }
  return RETIRED_MEMORY_SEARCH_REMOTE_KEYS.filter((key) => Object.prototype.hasOwnProperty.call(remote, key));
}

/** Whether a `memorySearch` block still holds the retired `fallback`. */
export function hasRetiredMemorySearchFallback(memorySearch: unknown): boolean {
  return isRecord(memorySearch) && Object.prototype.hasOwnProperty.call(memorySearch, "fallback");
}

/** Remove the retired `fallback` from a `memorySearch` block in place. Returns whether there was one. */
export function stripRetiredMemorySearchFallback(memorySearch: unknown): boolean {
  if (!hasRetiredMemorySearchFallback(memorySearch)) {
    return false;
  }
  delete (memorySearch as Record<string, unknown>).fallback;
  return true;
}

/**
 * Remove the retired keys from a `memorySearch` block in place, and `remote`
 * itself when nothing is left in it. Returns the names removed (`remote.apiKey`
 * and so on); empty when there were none, in which case nothing changed.
 */
export function stripRetiredMemorySearchKeys(memorySearch: unknown): string[] {
  const found = retiredMemorySearchKeysIn(memorySearch);
  if (found.length === 0 || !isRecord(memorySearch) || !isRecord(memorySearch.remote)) {
    return [];
  }
  const remote = memorySearch.remote;
  for (const key of found) {
    delete remote[key];
  }
  if (Object.keys(remote).length === 0) {
    delete memorySearch.remote;
  }
  return found.map((key) => `remote.${key}`);
}

/** The retired settings an agent entry carries, as config paths (`agents.list[<id>].memorySearch.remote.apiKey`). */
export function retiredMemorySearchSettingsInAgentEntry(agentId: string, entry: unknown): string[] {
  const memorySearch = isRecord(entry) ? entry.memorySearch : undefined;
  return retiredMemorySearchKeysIn(memorySearch).map((key) => `agents.list[${agentId}].memorySearch.remote.${key}`);
}

/**
 * The retired settings a raw config (`1p.json` as read, before its load's
 * migration removes them) carries, as config paths: names only, never a value.
 * The boot hands them to the re-add check (gateway/provider-readd-notice.ts),
 * since after the migration's write nothing else remembers them.
 */
export function retiredMemorySearchSettingsInConfig(raw: unknown): string[] {
  const agents = isRecord(raw) && isRecord(raw.agents) ? raw.agents : undefined;
  const defaults = isRecord(agents?.defaults) ? agents.defaults : undefined;
  const found = retiredMemorySearchKeysIn(defaults?.memorySearch).map(
    (key) => `agents.defaults.memorySearch.remote.${key}`,
  );
  const list = Array.isArray(agents?.list) ? agents.list : [];
  list.forEach((entry, index) => {
    // The id reaches the re-add notice's prompt, so only a valid agent id is named; otherwise the entry's place.
    const id =
      isRecord(entry) && typeof entry.id === "string" && isValidAgentId(entry.id) ? entry.id.trim() : String(index);
    found.push(...retiredMemorySearchSettingsInAgentEntry(id, entry));
  });
  return found;
}

/**
 * An agent entry without the retired keys, for a reader that validates it
 * against the strict schema. The entry handed in is never changed: a copy is
 * returned when there was something to drop, the same object otherwise.
 */
export function withoutRetiredAgentEntryKeys<T>(entry: T): T {
  if (
    !isRecord(entry) ||
    (retiredMemorySearchKeysIn(entry.memorySearch).length === 0 && !hasRetiredMemorySearchFallback(entry.memorySearch))
  ) {
    return entry;
  }
  const copy = structuredClone(entry) as Record<string, unknown>;
  stripRetiredMemorySearchKeys(copy.memorySearch);
  stripRetiredMemorySearchFallback(copy.memorySearch);
  return copy as T;
}
