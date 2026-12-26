import { isValidAgentId } from "../routing/session-key.js";

/**
 * The per-agent memory index was removed on 2026-11-15 (Frank: nothing in the
 * current design used it; the embedding layer stays, in src/embeddings/), and
 * with it every setting it read:
 *
 * - `agents.defaults.memorySearch` and `agents.list[].memorySearch`, whole
 *   (the top-level `memorySearch` an older build moved there, too);
 * - `memory.backend` and `memory.qmd` (the QMD backend). `memory.citations`
 *   stays: the memory plugin's prompt section reads it.
 * - `agents.defaults.compaction.postIndexSync`, which only paced the index's
 *   post-compaction sync.
 *
 * A config is never refused for them: each is accepted on load as a legacy
 * entry (legacy.rules.ts), checked without, and removed by the boot's legacy
 * migration write (legacy.migrations.part-3.ts). The embedding model the old
 * setting named (`memorySearch.provider` and `.model`) is carried into the
 * embeddings list first, from the config as stored, by the boot seed
 * (gateway/kind-lists-seed.ts). The index files under `<state>/memory/` are the
 * operator's data and stay on disk; nothing reads them now. No value is
 * logged.
 */

/** Where what the retired settings did went, for the boot's change log. */
export const RETIRED_MEMORY_INDEX_NOTE =
  "the per-agent memory index was removed; the embedding models are ordered on Admin > Routing & Models > Other Uses > Memory search";

/** The retired keys under the top-level `memory` block. */
export const RETIRED_MEMORY_BACKEND_KEYS = ["backend", "qmd"] as const;

/** Whether a block (`agents.defaults`, an agent entry, the config root) still holds a `memorySearch`. */
export function hasMemorySearch(block: unknown): boolean {
  return isRecord(block) && Object.hasOwn(block, "memorySearch");
}

/** Remove `memorySearch` from a block in place. Returns whether there was one. */
export function stripMemorySearch(block: unknown): boolean {
  if (!hasMemorySearch(block)) {
    return false;
  }
  delete (block as Record<string, unknown>).memorySearch;
  return true;
}

/** Remove the retired `postIndexSync` from a `compaction` block in place. Returns whether there was one. */
export function stripRetiredPostIndexSync(compaction: unknown): boolean {
  if (!isRecord(compaction) || !Object.hasOwn(compaction, "postIndexSync")) {
    return false;
  }
  delete compaction.postIndexSync;
  return true;
}

/** The retired keys a `memory` block carries, by name. */
export function retiredMemoryBackendKeysIn(memory: unknown): string[] {
  return isRecord(memory) ? RETIRED_MEMORY_BACKEND_KEYS.filter((key) => Object.hasOwn(memory, key)) : [];
}

/** Remove the retired keys from a `memory` block in place. Returns the keys removed. */
export function stripRetiredMemoryBackendKeys(memory: unknown): string[] {
  const found = retiredMemoryBackendKeysIn(memory);
  if (isRecord(memory)) {
    for (const key of found) {
      delete memory[key];
    }
  }
  return found;
}

/**
 * The embedding model the retired `memorySearch` named, read from a config as
 * stored: what the boot seed carries into the embeddings list. The first block
 * that names a provider wins: `agents.defaults.memorySearch`, then the
 * top-level `memorySearch` and the legacy `agent.memorySearch` that an older
 * build moved there. Undefined when none names one, or names `auto`.
 */
export function retiredMemorySearchPickOf(root: unknown): { provider: string; model: string } | undefined {
  if (!isRecord(root)) {
    return undefined;
  }
  const agents = isRecord(root.agents) ? root.agents : undefined;
  const defaults = isRecord(agents?.defaults) ? agents.defaults : undefined;
  const legacyAgent = isRecord(root.agent) ? root.agent : undefined;
  for (const memorySearch of [defaults?.memorySearch, root.memorySearch, legacyAgent?.memorySearch]) {
    if (!isRecord(memorySearch)) {
      continue;
    }
    const provider = typeof memorySearch.provider === "string" ? memorySearch.provider.trim() : "";
    if (!provider) {
      continue;
    }
    const model = typeof memorySearch.model === "string" ? memorySearch.model.trim() : "";
    return provider === "auto" ? undefined : { provider, model };
  }
  return undefined;
}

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
  "a remote provider embeds on its connection (Accounts page), and Ollama on models.providers.ollama";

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
 * An agent entry without its retired `memorySearch`, for a reader that
 * validates it against the strict schema. The entry handed in is never
 * changed: a copy is returned when there was something to drop, the same
 * object otherwise.
 */
export function withoutRetiredAgentEntryKeys<T>(entry: T): T {
  if (!hasMemorySearch(entry)) {
    return entry;
  }
  const copy = { ...(entry as Record<string, unknown>) };
  delete copy.memorySearch;
  return copy as T;
}
