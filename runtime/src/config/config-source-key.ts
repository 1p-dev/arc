/**
 * One cache key for "the agent roster this process would read right now".
 *
 * Several hot lookups cache a view derived from the COMPOSED config -- is this
 * agent jailed (agents/sandbox/sandboxed-agents.ts), which skills tree does it
 * load from (agents/skills/agent-skill-role.ts). They cached on the root config
 * file's mtime alone, and under `PLAYER_ONE_AGENT_FILES=only` -- the default, and what
 * mai runs -- that key does not move when the roster changes: an agent create
 * writes `<state>/agents/<id>/agent.json` and leaves 1p.json byte-
 * identical. A freshly forged sandboxed agent was therefore invisible to both
 * caches, and its very first turn was built on the answer "not sandboxed": the
 * operator nano prompt (97k chars, nano-agent-security and all) went to a
 * customer-facing model, and the sandbox skills, including `call-reply`, were
 * never force-loaded. The fail-closed invoke gate still refused the tools, so
 * the feature was simply unreachable until a restart.
 *
 * The explicit invalidators exist (`invalidateSandboxCache`,
 * `invalidateAgentRoleCache`) but had no production caller, and asking every
 * present and future agent writer to remember one is how they got that way.
 * A key that MOVES is not something a writer can forget, and it also covers a
 * write from another process, which no invalidator can. So this composes the
 * three things that move:
 *
 *  1. the root config file's `mtimeMs` and `size` -- any edit to 1p.json,
 *     ours or an external one;
 *  2. `agentsDirFingerprint()` -- the agents directory's mtime, which moves
 *     when `<id>/` is first created. A delete leaves `<id>/` behind with a
 *     `.deleted` tombstone, and re-creating that id reuses it, so neither
 *     moves it; in this process (3) catches them, and from another process
 *     nothing does until (1) or (3) moves. One extra `statSync`;
 *  3. a process-local generation, bumped by `clearConfigSnapshotCache()` in
 *     config/io.ts -- the single in-process "a config write committed" signal,
 *     which fires on agent-file-only commits too. That is the case (1) and (2)
 *     cannot see: an in-place edit of an existing `agent.json`, such as turning
 *     an agent's sandbox flag on, leaves both the root document and the agents
 *     directory untouched.
 *
 * This is the same key `configSnapshotCache` in config/io.ts already validates
 * itself against, and for the same reason (#663). Two `statSync` calls per
 * lookup, no directory walk, no polling, nothing added to a turn.
 *
 * The generation sits on a `Symbol.for` slot rather than a module variable
 * because the plugin loader compiles `player-one/plugin-sdk/*` in a registry of its
 * own: these modules are evaluated twice, and a module-scoped counter would be
 * one counter per graph -- the writer would bump the copy the reader is not
 * looking at.
 */

import * as fs from "node:fs";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { agentsDirFingerprint } from "./agent-files.js";

const CONFIG_SOURCE_GENERATION_KEY = Symbol.for("player-one.config.source-generation");
const CONFIG_CACHE_GENERATION_KEY = Symbol.for("player-one.config.cache-generation");

const state = resolveGlobalSingleton<{ generation: number }>(CONFIG_SOURCE_GENERATION_KEY, () => ({
  generation: 0,
}));

const cacheState = resolveGlobalSingleton<{ generation: number }>(CONFIG_CACHE_GENERATION_KEY, () => ({
  generation: 0,
}));

/**
 * Record that this process committed a config write. Called from
 * `clearConfigSnapshotCache()` so every writer is covered by the one signal
 * that already exists, rather than by a call each writer has to remember.
 */
export function noteConfigSourcesChanged(): void {
  state.generation += 1;
}

/** Process-wide monotonic counter bumped on every committed config write. */
export function getConfigSourcesGeneration(): number {
  return state.generation;
}

/**
 * Record that the in-process config cache or runtime config snapshot was
 * cleared or replaced (config reload, snapshot update, SIGUSR1 restart, or
 * explicit cache clear).
 */
export function noteConfigCacheCleared(): void {
  cacheState.generation += 1;
}

/** Process-wide monotonic counter bumped whenever `clearConfigCache()` runs. */
export function getConfigCacheGeneration(): number {
  return cacheState.generation;
}

/**
 * Cache key for a view composed from the config file plus the per-agent files.
 * Returns null when the config file cannot be statted, which callers treat as
 * "do not cache this answer".
 */
export function configSourceCacheKey(configPath: string): string | null {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(configPath);
  } catch {
    return null;
  }
  return `${stat.mtimeMs}:${stat.size}:${agentsDirFingerprint() ?? "-"}:${state.generation}`;
}
