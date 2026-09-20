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
 * WHAT THIS IS NOW. The execution-kind arm of one answer. The cache and the
 * projection moved to `./local-resource-principal.ts`, which reads the entries
 * once and answers three questions off them; this module keeps the a2a-shaped
 * accessors its callers were written against, and the refusal every boundary
 * raises. The kind is asked rather than the principal because `a2a` is what
 * these callers mean: a future execution kind with no local principal must not
 * quietly become "imported".
 *
 * The fail-open this reader used to carry is fixed there too: on a config it
 * cannot parse it serves the last projection that DID parse, rather than an
 * empty set that reads as "no agent is remote" at exactly the moment the
 * instance has least idea what is true.
 */

import { LOCAL_RESOURCE_PRINCIPAL_DENIAL } from "../../canon/agent-local-resource-principal.js";
import {
  agentExecutionKindForPrincipal,
  invalidateAgentLocalResourcePrincipalCache,
  listAgentIdsWithExecutionKind,
} from "./local-resource-principal.js";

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
  return agentExecutionKindForPrincipal(agentId) === "a2a";
}

/** Snapshot of every imported agent id, sorted. */
export function listImportedAgentIds(): string[] {
  return listAgentIdsWithExecutionKind("a2a");
}

/**
 * The refusal code every local-resource boundary raises.
 *
 * One string, so the UI, the tools and the tests recognise the same refusal
 * instead of pattern-matching prose. Owned by the canon now, because a boundary
 * refusing a principal it does not have is no longer only about an import; kept
 * under this name for the callers and the frozen contract written against it.
 */
export { LOCAL_RESOURCE_PRINCIPAL_DENIAL as IMPORTED_AGENT_LOCAL_RESOURCE_DENIAL } from "../../canon/agent-local-resource-principal.js";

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
      `${LOCAL_RESOURCE_PRINCIPAL_DENIAL}: agent "${agentId}" runs on another instance and has no local memory, workspaces, tools or credentials`,
    );
  }
}

/**
 * Force a cache drop. Correctness does not rest on it -- the key moves on its
 * own for every config change -- so this is for tests that write a fixture and
 * want the next read to be unambiguous.
 */
export function invalidateImportedAgentCache(): void {
  invalidateAgentLocalResourcePrincipalCache();
}
