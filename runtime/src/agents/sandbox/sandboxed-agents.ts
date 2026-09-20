/**
 * Sandbox-flag lookup for agents.
 *
 * Reads the config file and returns whether the target agent declares its OWN
 * active `sandbox` block. Deliberately not `resolveSandboxConfigForAgent`,
 * which merges the global sandbox defaults in: this answers "is this agent
 * jailed", not "what sandbox settings apply to it". Used by:
 *   - context_search (clamp to sandbox scope)
 *   - workspace_write_file (enforce protected paths)
 *   - the UI (lock icon)
 *
 * The cache is the shared one in `../policy/agent-entry-cache.ts`, keyed on
 * `configSourceCacheKey()` so it moves for a root-config edit, for an agent
 * directory appearing or disappearing, and for any config write this process
 * commits. The root config's mtime alone was NOT enough: under files-only agent
 * storage a create writes `<state>/agents/<id>/agent.json` and never touches
 * openclaw.json, so a freshly forged sandboxed agent read as not-sandboxed
 * until a restart and its first turn was built on the operator prompt.
 *
 * That shared cache is also where the fail-open this reader carried is fixed:
 * a config it cannot parse used to read as "no agent is jailed", which is the
 * permissive answer at the worst possible moment. It now serves the last
 * projection that DID parse.
 */

import { type AgentIdSetCache, createAgentIdSetCache } from "../policy/agent-entry-cache.js";

// Built on first use, never at module scope: see the note in
// `../policy/agent-entry-cache.ts` on the import cycle this module sits in.
let sandboxedAgentsCache: AgentIdSetCache | null = null;

function sandboxedAgents(): AgentIdSetCache {
  sandboxedAgentsCache ??= createAgentIdSetCache({
    stateKey: Symbol.for("easy.agents.sandbox.flag-cache"),
    matches: (entry) => isActiveSandboxMode(entry.sandbox),
  });
  return sandboxedAgentsCache;
}

/** Return true if the named agent declares an active `sandbox` block. */
export function isAgentSandboxed(agentId: string): boolean {
  return sandboxedAgents().has(agentId);
}

/** Snapshot of all sandboxed agent ids. */
export function listSandboxedAgents(): string[] {
  return sandboxedAgents().list();
}

/**
 * Force a cache drop. Correctness does not rest on it -- the key moves on its
 * own for every config change (see `configSourceCacheKey`) -- so this is for
 * tests that write a fixture and want the next read to be unambiguous.
 */
export function invalidateSandboxCache(): void {
  sandboxedAgents().invalidate();
}

/**
 * Inspect an agent entry's `sandbox` block and return true only when it
 * actually isolates the agent. `{mode: "off"}` is a valid not-sandboxed
 * marker. Anything else with a recognised isolation mode counts as
 * sandboxed. Exported so the provisioning sweep can classify entries it
 * already holds without paying the file-read cost of isAgentSandboxed().
 */
export function isActiveSandboxMode(sandbox: unknown): boolean {
  if (!sandbox || typeof sandbox !== "object") {
    return false;
  }
  const mode = (sandbox as { mode?: unknown }).mode;
  if (mode === undefined || mode === null) {
    // Legacy configs that set sandbox = {} with no mode. Historically these
    // were treated as active; keep that behaviour rather than flipping it
    // silently.
    return true;
  }
  if (typeof mode !== "string") {
    return false;
  }
  return mode !== "off" && mode !== "none" && mode !== "disabled";
}
