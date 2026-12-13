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
 * Whether a raw `sandbox.mode` value activates sandboxing.
 *
 * One reading shared by the principal classifier, the sandbox runtime config,
 * the call-time tool gate (`agents/sandbox/reachability.ts`) and the backend
 * policy: a missing, null, empty or non-string mode is NOT active (matching
 * `resolveSandboxConfigForAgent`'s `mode ?? "off"`), and explicit opt-out
 * strings (`"off"`, `"none"`, `"disabled"`) are NOT active. Any other
 * non-empty string fails closed as active.
 */
export function isActiveSandboxModeValue(mode: unknown): boolean {
  if (typeof mode !== "string") {
    return false;
  }
  const trimmed = mode.trim();
  if (!trimmed) {
    return false;
  }
  return trimmed !== "off" && trimmed !== "none" && trimmed !== "disabled";
}

/**
 * Inspect an agent entry's `sandbox` block and return true only when it
 * actually isolates the agent.
 *
 * `{mode: "off"}` is a valid not-sandboxed marker, and a block without a `mode`
 * (such as `{}` or `{uploadQuotaMb: 512}` or `{backend: "ssh"}` omitting
 * `mode`) resolves to `mode: "off"` in the runtime, so presence alone is never
 * active. Every classifying reader calls this predicate
 * (`agents/sandbox/sandbox-classifier-one-owner.test.ts`).
 */
export function isActiveSandboxMode(sandbox: unknown): boolean {
  if (!sandbox || typeof sandbox !== "object") {
    return false;
  }
  return isActiveSandboxModeValue((sandbox as { mode?: unknown }).mode);
}

/**
 * Combine an agent's own `sandbox` block with `agents.defaults.sandbox` using
 * the same precedence as `resolveSandboxConfigForAgent` (`agent.sandbox?.mode
 * ?? defaults.sandbox?.mode`). An agent block that only overrides settings
 * like `uploadQuotaMb` still inherits an active default mode, while a default
 * block with no `mode` never jails agents.
 */
export function resolveEffectiveSandboxBlock(agentSandbox: unknown, defaultSandbox: unknown): unknown {
  const agentMode =
    agentSandbox && typeof agentSandbox === "object" ? (agentSandbox as { mode?: unknown }).mode : undefined;
  if (agentMode !== undefined && agentMode !== null) {
    return agentSandbox;
  }
  const defaultMode =
    defaultSandbox && typeof defaultSandbox === "object" ? (defaultSandbox as { mode?: unknown }).mode : undefined;
  if (defaultMode !== undefined && defaultMode !== null) {
    return { mode: defaultMode };
  }
  return agentSandbox ?? defaultSandbox;
}

/**
 * Whether an agent entry is sandboxed after applying `agents.defaults.sandbox`
 * precedence (`agent.sandbox?.mode ?? defaults.sandbox?.mode`).
 *
 * Use this instead of `isActiveSandboxMode(entry.sandbox)` in every entry-shaped
 * reader so an agent block with no `mode` (e.g. `{}` or `{ uploadQuotaMb }`)
 * still inherits an active default mode such as `agents.defaults.sandbox.mode: "all"`.
 */
export function isEffectiveSandboxActive(
  entry: { sandbox?: unknown } | null | undefined,
  defaultSandbox: unknown,
): boolean {
  return isActiveSandboxMode(resolveEffectiveSandboxBlock(entry?.sandbox, defaultSandbox));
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
