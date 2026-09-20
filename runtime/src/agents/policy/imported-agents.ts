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
 * The cache is the shared one in `./agent-entry-cache.ts`, which is also where
 * the fail-open this reader used to carry is fixed: on a config it cannot
 * parse it now serves the last projection that DID parse, rather than an empty
 * set that reads as "no agent is remote" at exactly the moment the instance
 * has least idea what is true.
 */

import { resolveAgentExecutionKind } from "../../canon/agent-execution-kind.js";
import { type AgentIdSetCache, createAgentIdSetCache } from "./agent-entry-cache.js";

// Built on first use, never at module scope: see the note in
// `./agent-entry-cache.ts` on the import cycle and `__name is not a function`.
let importedAgentsCache: AgentIdSetCache | null = null;

function importedAgents(): AgentIdSetCache {
  importedAgentsCache ??= createAgentIdSetCache({
    stateKey: Symbol.for("easy.agents.a2a.imported-cache"),
    matches: (entry) => resolveAgentExecutionKind(entry.runtime as { type?: unknown } | undefined) === "a2a",
  });
  return importedAgentsCache;
}

/**
 * Is this agent id registered as an imported (`a2a`) agent?
 *
 * An id that is not registered at all answers false, which is correct: a
 * forged caller id names nothing, and the boundaries that ask this go on to
 * refuse it for not existing rather than for being imported. The one thing this
 * must never do is answer false for an id that IS registered as `a2a`, which is
 * why an unreadable config keeps the previous answer instead of forgetting.
 */
export function isImportedAgentId(agentId: string | null | undefined): boolean {
  return importedAgents().has(agentId);
}

/** Snapshot of every imported agent id, sorted. */
export function listImportedAgentIds(): string[] {
  return importedAgents().list();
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
  importedAgents().invalidate();
}
