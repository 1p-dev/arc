/**
 * Reading a fact off the canonical agent registration, cheaply and safely.
 *
 * Three modules had this same twenty lines: the sandbox flag, the skill role
 * and the imported-agent lookup. Each resolved the config path, took
 * `configSourceCacheKey`, composed the per-agent files in, projected
 * `agents.list` into a set, and kept the result on a `Symbol.for` slot because
 * the plugin loader evaluates parts of this tree in a second module registry
 * and a module-scoped cache would only ever be half-invalidated.
 *
 * THE BUG ALL THREE SHARED. On a config the reader could not parse, every one
 * of them returned an EMPTY projection. For the sandbox flag that reads as "no
 * agent is jailed"; for the imported lookup, as "no agent is remote". Both are
 * the permissive answer, produced at exactly the moment the instance has least
 * idea what is true. A half-written config during a save, a disk that returned
 * a short read, a container killed mid-write: any of those and a boundary that
 * is meant to deny says yes.
 *
 * WHAT IT DOES INSTEAD. It keeps the last projection that parsed and serves
 * that. A failed read never widens what the instance believes; it freezes it at
 * the last thing it actually saw. An empty projection is returned only when
 * there has never been a good read, and in that state nothing is registered at
 * all, so the registration checks above these predicates refuse anyway. The
 * alternative -- answering "yes" to every id on an unreadable config -- is the
 * literal reading of fail-closed and it would stop the whole instance, which is
 * not a safety property, it is an outage.
 *
 * `stale` is exposed so a caller that wants to log or degrade differently can;
 * none does yet, and it is there because silently serving a frozen answer with
 * no way to tell is the defect one layer up.
 *
 * CALL THE FACTORY LAZILY, NEVER AT MODULE SCOPE. Its callers sit inside an
 * import cycle (`sandboxed-agents` -> here -> `config/mutate` -> ... ->
 * `agent-registry` -> `sandboxed-agents`), and a factory call during module
 * evaluation runs before the bundler's own helpers are defined. Under vitest it
 * survives; under the real CLI loader the gateway dies at boot with
 * `TypeError: __name is not a function`, naming an esbuild helper and not the
 * cycle. Found by the two-instance e2e, which is the only thing in the suite
 * that boots a real gateway. Every caller below builds its cache on first use.
 */

import { isSamePath, resolvePlayerOneConfigPath } from "../../canon/paths.js";
import { configSourceCacheKey, getConfigSourcesGeneration, onConfigCommitted } from "../../config/config-source-key.js";
import { readConfigSourceForProjection } from "../../config/io.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

/** The shape a projection sees. Deliberately loose: each reader wants its own keys. */
export type AgentEntryRecord = Record<string, unknown> & { id?: unknown };

export type AgentEntryCacheRead<TProjection> = {
  value: TProjection;
  /** True when the config could not be read and this is the last good answer. */
  stale: boolean;
  /**
   * True when the answer is stale and either no good read was ever captured or
   * an in-process write bumped the config-source generation after this cached
   * projection was captured.
   */
  generationStale: boolean;
};

export type AgentEntryCache<TProjection> = {
  read: () => AgentEntryCacheRead<TProjection>;
  /** The projection alone, for the common caller that does not branch on staleness. */
  value: () => TProjection;
  invalidate: () => void;
};

type CacheSlot<TProjection> = {
  key: string;
  value: TProjection;
  generation: number;
} | null;

/**
 * A cache over one projection of `agents.list`.
 *
 * `project` must be pure and must not throw; a throw is treated as an
 * unreadable config, which is the safe reading either way.
 */
export function createAgentEntryCache<TProjection>(params: {
  /** A `Symbol.for` key, so both module graphs share one slot. */
  stateKey: symbol;
  /**
   * `defaults` is `agents.defaults` from the same read.
   *
   * Passed because a fact about an agent is not always on the agent's own entry:
   * `agents.defaults.sandbox` is what the call-time tool gate falls back to
   * (`agents/sandbox/reachability.ts`), so a projection that reads only
   * `entry.sandbox` disagrees with the runtime about every agent that has no
   * block of its own. Optional in the signature so a projection that does not
   * care ignores it.
   */
  project: (
    entries: readonly AgentEntryRecord[],
    defaults?: AgentEntryRecord,
    session?: Record<string, unknown>,
  ) => TProjection;
  /** What to answer before any successful read. */
  empty: () => TProjection;
}): AgentEntryCache<TProjection> {
  /**
   * Resolved on first USE, never at module evaluation.
   *
   * Every caller builds its cache at module scope, and this module imports the
   * config reader, so doing any work here puts a module-initialisation cycle in
   * the graph: `sandboxed-agents` -> here -> `config/mutate` -> ... ->
   * `agent-registry` -> `sandboxed-agents`. It fails as
   * `Cannot access '__vite_ssr_import_N__' before initialization`, which names
   * a bundler symbol and not the cycle, and it took a whole test suite
   * collecting zero tests to say so.
   */
  const slot = (): { cache: CacheSlot<TProjection> } => {
    const state = resolveGlobalSingleton<{ cache: CacheSlot<TProjection> }>(params.stateKey, () => ({ cache: null }));
    onConfigCommitted(params.stateKey, (committedPath, committed, generation, options) => {
      const configPath = resolvePlayerOneConfigPath();
      if (!isSamePath(committedPath, configPath)) {
        return;
      }
      if (!options.seedWhenCold && state.cache === null) {
        return;
      }
      if (configSourceCacheKey(configPath) === null) {
        return;
      }
      const config = committed as {
        agents?: { list?: AgentEntryRecord[]; defaults?: AgentEntryRecord };
        session?: Record<string, unknown>;
      };
      const entries = Array.isArray(config.agents?.list) ? config.agents.list : [];
      const defaults = config.agents?.defaults;
      const session = config.session && typeof config.session === "object" ? config.session : undefined;
      try {
        const value = params.project(entries, defaults, session);
        // Keep key="" so the next readable disk check still re-reads disk fresh,
        // while lastGood() serves this committed projection if disk turns unreadable.
        state.cache = { key: "", value, generation };
      } catch {
        state.cache = null;
      }
    });
    return state;
  };

  const lastGood = (): AgentEntryCacheRead<TProjection> => {
    const state = slot();
    const generationStale = state.cache === null || state.cache.generation !== getConfigSourcesGeneration();
    // Always preserve a previously valid projection rather than reverting to
    // params.empty() (which reads as "nobody is jailed and nobody is remote" to
    // callers reading value() directly). Callers that must fail closed on a
    // stale generation inspect `stale && generationStale`.
    return {
      value: state.cache ? state.cache.value : params.empty(),
      stale: true,
      generationStale,
    };
  };

  const read = (): AgentEntryCacheRead<TProjection> => {
    const state = slot();
    const configPath = resolvePlayerOneConfigPath();
    const key = configSourceCacheKey(configPath);
    if (key === null) {
      return lastGood();
    }
    const generation = getConfigSourcesGeneration();
    if (state.cache && state.cache.key !== "" && state.cache.key === key && state.cache.generation === generation) {
      return { value: state.cache.value, stale: false, generationStale: false };
    }
    let entries: readonly AgentEntryRecord[];
    let defaults: AgentEntryRecord | undefined;
    let session: Record<string, unknown> | undefined;
    try {
      // Read as the runtime reads it (JSON5, `$include`s, agent files): a
      // stricter read disagreed with the runtime about which agents exist,
      // and with the jail status failing closed that became wrong answers
      // (review of the jail floor trim follow-ups, 2026-10-20, should-fix 1).
      const config = readConfigSourceForProjection(configPath) as {
        agents?: { list?: AgentEntryRecord[]; defaults?: AgentEntryRecord };
        session?: Record<string, unknown>;
      };
      entries = Array.isArray(config.agents?.list) ? config.agents.list : [];
      defaults = config.agents?.defaults;
      session = config.session && typeof config.session === "object" ? config.session : undefined;
    } catch {
      return lastGood();
    }
    let value: TProjection;
    try {
      value = params.project(entries, defaults, session);
    } catch {
      return lastGood();
    }
    state.cache = { key, value, generation };
    return { value, stale: false, generationStale: false };
  };

  return {
    read,
    value: () => read().value,
    invalidate: () => {
      slot().cache = null;
    },
  };
}

export type AgentIdSetCache = {
  has: (agentId: string | null | undefined) => boolean;
  list: () => string[];
  invalidate: () => void;
};

/** The common case: the set of agent ids whose entry matches a predicate. */
export function createAgentIdSetCache(params: {
  stateKey: symbol;
  matches: (entry: AgentEntryRecord) => boolean;
}): AgentIdSetCache {
  const cache = createAgentEntryCache<Set<string>>({
    stateKey: params.stateKey,
    empty: () => new Set<string>(),
    project: (entries) => {
      const ids = new Set<string>();
      for (const entry of entries) {
        if (typeof entry?.id === "string" && entry.id.length > 0 && params.matches(entry)) {
          ids.add(entry.id);
        }
      }
      return ids;
    },
  });
  return {
    has: (agentId) => (agentId ? cache.value().has(agentId) : false),
    list: () => Array.from(cache.value()).toSorted(),
    invalidate: cache.invalidate,
  };
}
