/**
 * What LOCAL RESOURCE PRINCIPAL an agent has: full local, sandboxed, or none.
 *
 * One question with three answers, asked by everything that hands an agent a
 * piece of this machine: a workspace directory, a memory space, a vault
 * surface, a skill role, a tool policy, a media root, a context source, a
 * search scope.
 *
 * WHY ONE ANSWER AND NOT TWO PREDICATES. Before this there were two, asked
 * separately and never together: `isAgentSandboxed` (is it jailed) and
 * `isImportedAgentId` (is it somebody else's). A resolver that asked only the
 * first read `false` for a remote agent and handed it the full local surface,
 * which is the defect the section-01 review found at nine sites and closed by
 * adding the second check at each of them. That is a deny-list: the next
 * resolver keyed on an agent id would not know to ask. Three answers from one
 * question cannot be half-asked -- a call site that ignores `none` is visible
 * at the call site, and the guard beside this module makes a new resolver that
 * asks neither predicate fail loudly.
 *
 * THE ORDER IS THE POINT. Execution kind first: an agent whose turns run on
 * another instance has no principal here whatever its `sandbox` block says,
 * and an unrecognised kind denies rather than guessing. Only then the sandbox
 * block, which is a property of a LOCAL agent.
 *
 * AN ENTRY THAT DOES NOT EXIST ANSWERS `local`, deliberately. That is what the
 * two predicates it replaces both answered (false, false), it is what a
 * files-only registration with no config entry is, and the alternative is an
 * instance that denies every resource to every id the moment a config read
 * comes back short -- an outage wearing the costume of a safety property. What
 * stops a forged id is registration, which is a different authority
 * (`engram/concepts/decisions/agent-registration-authority.md`); the caches
 * that feed this serve the last projection that DID parse for the same reason.
 *
 * This module is the FACT: the vocabulary and the derivation from one entry.
 * The by-id answer, which needs the composed agent list and therefore a config
 * read, is `agents/policy/local-resource-principal.ts` -- one accessor, built
 * on the shared entry cache. It lives there and not here because the cache
 * reaches `config/mutate.js`, and an import of that from the canon, which
 * every low-level module already imports, is the import cycle that produced a
 * `__name is not a function` at gateway boot on 2026-09-20.
 */

import { agentRuntimeGrantsLocalResourcePrincipal } from "./agent-execution-kind.js";

export const AGENT_LOCAL_RESOURCE_PRINCIPALS = [
  /** This instance's own agent, with the full local surface. */
  "local",
  /** This instance's own agent, jailed: the sandbox's surface and no more. */
  "sandboxed",
  /** No local surface at all. Today: an agent whose turns run on a peer. */
  "none",
] as const;

export type AgentLocalResourcePrincipal = (typeof AGENT_LOCAL_RESOURCE_PRINCIPALS)[number];

export function isAgentLocalResourcePrincipal(value: unknown): value is AgentLocalResourcePrincipal {
  return typeof value === "string" && (AGENT_LOCAL_RESOURCE_PRINCIPALS as readonly string[]).includes(value);
}

/** The shape this derivation reads. An agent entry, or the part of one it needs. */
export type AgentLocalResourceEntry = {
  runtime?: { type?: unknown } | null;
  sandbox?: unknown;
};

/**
 * Inspect an agent entry's `sandbox` block and return true only when it
 * actually isolates the agent.
 *
 * `{mode: "off"}` is a valid not-sandboxed marker, so PRESENCE is not the
 * test: the classification has been restated by hand three times and every
 * restatement read presence instead of value, which disagrees on exactly the
 * agents an operator has deliberately taken out of the jail
 * (`agents/sandbox/sandbox-classifier-one-owner.test.ts` pins that, and its
 * readers keep importing this through `agents/sandbox/sandboxed-agents.ts`).
 *
 * Moved here from that module unchanged, because the principal below is built
 * on it and the canon cannot import the agents layer.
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

/**
 * The principal one agent entry carries.
 *
 * An absent entry is `local`: see the note above on why that is the honest
 * answer and not the permissive one.
 */
export function resolveAgentLocalResourcePrincipalFromEntry(
  entry: AgentLocalResourceEntry | null | undefined,
): AgentLocalResourcePrincipal {
  if (!entry) {
    return "local";
  }
  // Which kinds grant a local principal is the execution kind's own fact, and
  // it fails closed on a kind this build does not know: a boundary that allows
  // a value it did not understand is the defect the vocabulary exists to
  // prevent. Restating the list here would be its second owner.
  if (!agentRuntimeGrantsLocalResourcePrincipal(entry.runtime)) {
    return "none";
  }
  return isActiveSandboxMode(entry.sandbox) ? "sandboxed" : "local";
}

/**
 * The refusal code every local-resource boundary raises for an agent with no
 * principal here.
 *
 * The SPELLING is frozen: it is on the wire and in the Connections page's
 * vocabulary, and it was minted when the only principal-less agent was an
 * imported one. `imported-agents.ts` re-exports it under its old name for the
 * callers written against that.
 */
export const LOCAL_RESOURCE_PRINCIPAL_DENIAL = "imported_agent_no_local_resources";

/** May an agent with this principal touch this instance's resources at all? */
export function principalGrantsLocalResources(principal: AgentLocalResourcePrincipal): boolean {
  return principal !== "none";
}

/** Is an agent with this principal confined to the sandbox's surface? */
export function principalIsJailed(principal: AgentLocalResourcePrincipal): boolean {
  return principal === "sandboxed";
}
