/**
 * Which agent ids are IMPORTED, i.e. registered with the `a2a` execution kind
 * and therefore executed on another instance.
 *
 * The answer comes from the canonical registration and nothing else, per
 * `engram/concepts/decisions/agent-registration-authority.md`: a directory, a
 * profile, a project link or a caller-supplied id is not an existence
 * authority, so none of them can make an agent imported and none of them can
 * make an imported agent local. `composeAgentsIntoConfig` is what projects the
 * per-agent `agent.json` files into `agents.list`, which is why it is used here
 * rather than a bare read of the root config.
 *
 * Deliberately a sibling of `agents/sandbox/sandboxed-agents.ts` and not part
 * of `src/a2a/`: the two access boundaries that consult it
 * (`workspaces/access.ts`, `knowledge/memory-system-access.ts`) sit on hot
 * paths, and pulling the A2A protocol modules, its store and its signature
 * library into their import graph to answer a one-field question is exactly the
 * transitive-import defect the plugin-graph budget guard exists to catch. This
 * module imports the canon vocabulary and the config reader, nothing else.
 *
 * Cached on the config source key, like the sandbox flag, so a per-turn lookup
 * is cheap and a freshly registered import is visible without a restart. The
 * cache lives on a `Symbol.for` slot because the plugin loader evaluates parts
 * of this tree in a second module registry, and two module-scoped caches would
 * mean an invalidation clearing only one of them.
 */

import * as fs from "node:fs";
import { resolveAgentExecutionKind } from "../../canon/agent-execution-kind.js";
import { resolveEasyConfigPath } from "../../canon/paths.js";
import { configSourceCacheKey } from "../../config/config-source-key.js";
import { composeAgentsIntoConfig } from "../../config/mutate.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

interface CacheState {
  key: string;
  importedIds: Set<string>;
}

const IMPORTED_AGENT_STATE_KEY = Symbol.for("easy.agents.a2a.imported-cache");

const state = resolveGlobalSingleton<{ cache: CacheState | null }>(IMPORTED_AGENT_STATE_KEY, () => ({
  cache: null,
}));

function readAndCache(): CacheState {
  const configPath = resolveEasyConfigPath();
  const key = configSourceCacheKey(configPath);
  if (key === null) {
    return { key: "", importedIds: new Set() };
  }
  if (state.cache && state.cache.key === key) {
    return state.cache;
  }

  let config: { agents?: { list?: Array<{ id?: string; runtime?: { type?: unknown } }> } } = {};
  try {
    config = composeAgentsIntoConfig(JSON.parse(fs.readFileSync(configPath, "utf-8")));
  } catch {
    return { key, importedIds: new Set() };
  }

  const ids = new Set<string>();
  const list = Array.isArray(config.agents?.list) ? config.agents.list : [];
  for (const entry of list) {
    if (typeof entry?.id !== "string" || !entry.id) {
      continue;
    }
    if (resolveAgentExecutionKind(entry.runtime) === "a2a") {
      ids.add(entry.id);
    }
  }
  state.cache = { key, importedIds: ids };
  return state.cache;
}

/**
 * Is this agent id registered as an imported (`a2a`) agent?
 *
 * An id that is not registered at all answers false, which is correct: a
 * forged caller id names nothing, and the boundaries that ask this go on to
 * refuse it for not existing rather than for being imported. The one thing this
 * must never do is answer false for an id that IS registered as `a2a`.
 */
export function isImportedAgentId(agentId: string | null | undefined): boolean {
  if (!agentId) {
    return false;
  }
  return readAndCache().importedIds.has(agentId);
}

/** Snapshot of every imported agent id, sorted. */
export function listImportedAgentIds(): string[] {
  return Array.from(readAndCache().importedIds).toSorted();
}

/**
 * The refusal code every local-resource boundary raises for an imported agent.
 *
 * One string, so the UI, the tools and the tests recognise the same refusal
 * instead of pattern-matching prose.
 */
export const IMPORTED_AGENT_LOCAL_RESOURCE_DENIAL = "imported_agent_no_local_resources";

/**
 * Throw the canonical refusal when the caller is an imported agent.
 *
 * Callers that return a verdict object rather than throwing should test
 * `isImportedAgentId` and answer with their own "no access" shape; this is for
 * the boundaries whose contract is already an exception.
 */
export function assertNotImportedAgent(agentId: string | null | undefined): void {
  if (isImportedAgentId(agentId)) {
    throw new Error(
      `${IMPORTED_AGENT_LOCAL_RESOURCE_DENIAL}: agent "${agentId}" runs on another instance and has no local memory, workspaces, tools or credentials`,
    );
  }
}

/**
 * Force a cache drop. Correctness does not rest on it -- the key moves on its
 * own for every config change -- so this is for tests that write a fixture and
 * want the next read to be unambiguous.
 */
export function invalidateImportedAgentCache(): void {
  state.cache = null;
}
