/**
 * The one by-id answer to "what may this agent touch on this machine".
 *
 * The fact and its derivation are the canon's
 * (`canon/agent-local-resource-principal.ts`); what is here is the accessor,
 * because answering by ID needs the composed agent list and therefore a config
 * read. One cache, one projection, four questions off it:
 *
 *   resolveAgentLocalResourcePrincipal   local | sandboxed | none
 *   isAgentJailed                        the sandbox arm, for a jail-shaped caller;
 *                                        true when the registry cannot say
 *   readAgentJailStatus                  jailed | not_jailed | unknown
 *   agentPrincipalOnRegistration         the principal, or null with no
 *                                        registration, for a caller that fails closed
 *   agentExecutionKindForPrincipal       the kind, for the callers that need
 *                                        the kind itself rather than the principal
 *
 * IT REPLACES TWO CACHES over the same entries. `agents/sandbox/sandboxed-agents.ts`
 * projected the sandbox flag and `agents/policy/imported-agents.ts` projected
 * the `a2a` set; both now read this. That is one config read instead of two and,
 * more to the point, one place where the answer can be wrong.
 *
 * The cache is the shared `./agent-entry-cache.ts`, keyed on
 * `configSourceCacheKey()` so it moves for a root-config edit, for an agent
 * directory appearing or disappearing, and for any config write this process
 * commits -- the root config's mtime alone is not enough, because a files-only
 * create writes `<state>/agents/<id>/agent.json` and never touches the root. On
 * a config it cannot parse it serves the last projection that DID parse rather
 * than an empty one, which would read as "nobody is jailed and nobody is
 * remote" at exactly the moment the instance has least idea what is true.
 */

import * as fs from "node:fs";
import { resolveAgentExecutionKind, type AgentExecutionKind } from "../../canon/agent-execution-kind.js";
import {
  isActiveSandboxMode,
  LOCAL_RESOURCE_PRINCIPAL_DENIAL,
  resolveAgentLocalResourcePrincipalFromEntry,
  resolveEffectiveSandboxBlock,
  type AgentLocalResourcePrincipal,
} from "../../canon/agent-local-resource-principal.js";
import { resolvePlayerOneConfigPath } from "../../canon/paths.js";
import { agentsDirFingerprint } from "../../config/agent-files.js";
import { canonicalizeMainSessionAlias, resolveAgentMainSessionKey } from "../../config/sessions/main-session.js";
import type { SessionScope } from "../../config/sessions/types.js";
import { createAgentEntryCache, type AgentEntryCache } from "./agent-entry-cache.js";

type PrincipalRow = {
  principal: AgentLocalResourcePrincipal;
  /** The principal from the agent's own entry, without the instance's default jail. */
  ownPrincipal: AgentLocalResourcePrincipal;
  /** Normalized effective sandbox mode when active (`agent.sandbox?.mode ?? defaults.sandbox?.mode`), or null. */
  effectiveSandboxMode: string | null;
  kind: AgentExecutionKind | null;
};
type SessionMainConfig = { scope?: SessionScope; mainKey?: string };
type PrincipalProjection = {
  rows: Map<string, PrincipalRow>;
  /** Active `agents.defaults.sandbox.mode` for unregistered agents, or null when off. */
  defaultSandboxMode: string | null;
  session?: SessionMainConfig;
};

function activeDefaultSandboxMode(defaultSandbox: unknown): string | null {
  if (!isActiveSandboxMode(defaultSandbox)) {
    return null;
  }
  const mode = (defaultSandbox as { mode?: unknown }).mode;
  return typeof mode === "string" ? mode.trim() : null;
}

function normalizeSessionMainConfig(raw: Record<string, unknown> | undefined): SessionMainConfig | undefined {
  if (!raw) {
    return undefined;
  }
  const scope = raw.scope === "global" || raw.scope === "per-sender" ? raw.scope : undefined;
  const mainKey = typeof raw.mainKey === "string" && raw.mainKey.trim() ? raw.mainKey.trim() : undefined;
  return scope || mainKey ? { ...(scope ? { scope } : {}), ...(mainKey ? { mainKey } : {}) } : undefined;
}

function isMainSessionForAgent(agentId: string, sessionKey: string, session?: SessionMainConfig): boolean {
  const cfg = session ? { session } : undefined;
  const mainSessionKey = session?.scope === "global" ? "global" : resolveAgentMainSessionKey({ cfg, agentId });
  return canonicalizeMainSessionAlias({ cfg, agentId, sessionKey }).trim() === mainSessionKey.trim();
}

function defaultPrincipalFor(
  projection: PrincipalProjection,
  agentId: string,
  sessionKey?: string | null,
): AgentLocalResourcePrincipal {
  if (!projection.defaultSandboxMode) {
    return "local";
  }
  if (projection.defaultSandboxMode !== "non-main") {
    return "sandboxed";
  }
  const key = sessionKey?.trim();
  if (!key) {
    return "local";
  }
  return isMainSessionForAgent(agentId, key, projection.session) ? "local" : "sandboxed";
}

function rowPrincipalFor(
  row: PrincipalRow,
  projection: PrincipalProjection,
  agentId: string,
  sessionKey?: string | null,
): AgentLocalResourcePrincipal {
  if (row.principal === "sandboxed" && row.effectiveSandboxMode === "non-main") {
    const key = sessionKey?.trim();
    if (key && isMainSessionForAgent(agentId, key, projection.session)) {
      return "local";
    }
  }
  return row.principal;
}

// Built on first use, never at module scope: see the note in
// `./agent-entry-cache.ts` on the import cycle and `__name is not a function`.
let principalCache: AgentEntryCache<PrincipalProjection> | null = null;

function principals(): AgentEntryCache<PrincipalProjection> {
  principalCache ??= createAgentEntryCache<PrincipalProjection>({
    stateKey: Symbol.for("player-one.agents.local-resource-principal-cache"),
    empty: () => ({ rows: new Map(), defaultSandboxMode: null }),
    project: (entries, defaults, session) => {
      const rows = new Map<string, PrincipalRow>();
      // THE INSTANCE'S DEFAULT JAIL IS PART OF THE ANSWER, and leaving it out
      // made this disagree with the runtime about a whole class of agents. The
      // call-time tool gate reads `agentCfg?.sandbox?.mode ??
      // cfg?.agents?.defaults?.sandbox?.mode` (`agents/sandbox/reachability.ts`),
      // so on an instance whose default is a jail, an agent with no block of its
      // own IS jailed everywhere it matters while this projection answered
      // `local`. The direction was safe -- more denied, not less -- but an
      // operator was told their jailed agent was not sandboxed, and a canon that
      // is the one owner of a fact has to be the one owner of all of it.
      const defaultSandbox = (defaults as { sandbox?: unknown } | undefined)?.sandbox;
      for (const entry of entries) {
        if (typeof entry.id !== "string" || !entry.id) {
          continue;
        }
        const shaped = entry as { runtime?: { type?: unknown } | null; sandbox?: unknown };
        const effectiveSandbox = resolveEffectiveSandboxBlock(shaped.sandbox, defaultSandbox);
        rows.set(entry.id, {
          principal: resolveAgentLocalResourcePrincipalFromEntry({
            ...shaped,
            // Same mode precedence as `resolveSandboxConfigForAgent` and the
            // call-time tool gate: `agent.sandbox?.mode ?? defaults.sandbox?.mode`.
            sandbox: effectiveSandbox,
          }),
          ownPrincipal: resolveAgentLocalResourcePrincipalFromEntry(shaped),
          effectiveSandboxMode: activeDefaultSandboxMode(effectiveSandbox),
          kind: resolveAgentExecutionKind(shaped.runtime),
        });
      }
      const sessionCfg = normalizeSessionMainConfig(session);
      return {
        rows,
        defaultSandboxMode: activeDefaultSandboxMode(defaultSandbox),
        ...(sessionCfg ? { session: sessionCfg } : {}),
      };
    },
  });
  return principalCache;
}

function rowFor(agentId: string | null | undefined): PrincipalRow | undefined {
  if (typeof agentId !== "string" || !agentId) {
    return undefined;
  }
  return principals().value().rows.get(agentId);
}

/**
 * What this agent id may touch here.
 *
 * An id with no registration inherits `agents.defaults.sandbox` when active (with `mode: "non-main"` keeping the
 * agent's main session `local` and sandboxing non-main sessions when `sessionKey` is given), and otherwise answers
 * `local`.
 */
export function resolveAgentLocalResourcePrincipal(
  agentId: string | null | undefined,
  opts?: { sessionKey?: string | null },
): AgentLocalResourcePrincipal {
  if (typeof agentId !== "string" || !agentId) {
    return "local";
  }
  const projection = principals().value();
  const row = projection.rows.get(agentId);
  if (row) {
    return rowPrincipalFor(row, projection, agentId, opts?.sessionKey);
  }
  return defaultPrincipalFor(projection, agentId, opts?.sessionKey);
}

/** True when this agent may touch this instance's resources at all. */
export function agentHasLocalResourcePrincipal(agentId: string | null | undefined): boolean {
  return resolveAgentLocalResourcePrincipal(agentId) !== "none";
}

/**
 * True when this agent is jailed.
 *
 * For a caller whose decision really is jail-shaped: the sandbox's own tools,
 * the prompt it is built with, the shape of a notice. A caller deciding whether
 * to HAND OVER a resource asks for the principal instead, so that `none` is a
 * case it has to answer rather than one it can read as "not jailed".
 */
export function isAgentJailed(agentId: string | null | undefined, opts?: { sessionKey?: string | null }): boolean {
  return readAgentJailStatus(agentId, opts) !== "not_jailed";
}

/**
 * Whether this agent is jailed, with a third answer for "cannot tell".
 *
 * `isAgentJailed` used to read `local` for any id the registry did not name,
 * and the registry names nobody when it has never been read: a config that
 * exists and cannot be parsed, before any good read, made every agent's jail
 * check say no (review of the jail floor trim, 2026-10-20, note 2). So:
 *
 *  - an agent the registration names is `jailed` or `not_jailed` by its
 *    principal, from the last good read when the current one fails (the
 *    cache's own rule: a failed read never widens what the instance believes);
 *  - an agent a FRESH read does not name is `not_jailed`, the resolver's
 *    reading of an unregistered id;
 *  - an agent no readable registration names is `unknown`, unless nothing is
 *    registered anywhere (no config file and no agent files), which is a
 *    fresh install rather than an unreadable one.
 *
 * `isAgentJailed` answers true for `unknown`, so every jail-shaped decision
 * takes the jailed branch when the registry cannot be read. A caller that
 * would destroy something on a yes (the cron drop of jailed agents' timers)
 * asks for `jailed` itself.
 */
export type AgentJailStatus = "jailed" | "not_jailed" | "unknown";

export function readAgentJailStatus(
  agentId: string | null | undefined,
  opts?: { sessionKey?: string | null },
): AgentJailStatus {
  return jailStatusBy(agentId, "principal", opts?.sessionKey);
}

/**
 * True when the agent's own sandbox block jails it, the instance's default
 * jail (`agents.defaults.sandbox`) left out: what the agent is, as the boot's
 * tool sweep reads it (registry/provision.ts), rather than where it runs today.
 *
 * For the record of an agent's profile (`agents/agent-profiles/guess.ts`),
 * which must not take the instance's default for the agent's own: the default
 * can be turned off, and a record of it would outlive it. Every decision about
 * what the agent may do now asks `isAgentJailed`, which counts the default.
 * True when the registry cannot say, as `isAgentJailed` is.
 */
export function isAgentJailedByItsOwnBlock(agentId: string | null | undefined): boolean {
  return jailStatusBy(agentId, "ownPrincipal") !== "not_jailed";
}

function jailStatusBy(
  agentId: string | null | undefined,
  field: "principal" | "ownPrincipal",
  sessionKey?: string | null,
): AgentJailStatus {
  if (typeof agentId !== "string" || !agentId) {
    return "not_jailed";
  }
  const { value, stale, generationStale } = principals().read();
  const row = value.rows.get(agentId);
  if (row) {
    const resolved = field === "principal" ? rowPrincipalFor(row, value, agentId, sessionKey) : row.ownPrincipal;
    if (resolved === "sandboxed") {
      return "jailed";
    }
    return stale && generationStale ? "unknown" : "not_jailed";
  }
  if (field === "principal" && defaultPrincipalFor(value, agentId, sessionKey) === "sandboxed") {
    return "jailed";
  }
  if (!stale || nothingRegisteredAnywhere()) {
    return "not_jailed";
  }
  return "unknown";
}

/**
 * Can the registry be read now? False while a config that exists does not
 * parse (the case `readAgentJailStatus` answers `unknown` for). For a caller
 * that must not take an empty answer for a true one, such as a one-off sweep
 * over every jailed agent (`2026-10-21-public-chat-marks`).
 */
export function agentRegistryReadable(): boolean {
  return !principals().read().stale || nothingRegisteredAnywhere();
}

/** No config file and no agent files: a fresh install, where nobody can be jailed. */
function nothingRegisteredAnywhere(): boolean {
  if (fs.existsSync(resolvePlayerOneConfigPath())) {
    return false;
  }
  const agentsDir = agentsDirFingerprint();
  return agentsDir === null || agentsDir === "absent";
}

/**
 * The principal on this agent's registration, or null when there is none to
 * read. For a caller that must fail CLOSED on an unknown id, where the `local`
 * that `resolveAgentLocalResourcePrincipal` answers for one would widen
 * something: the regex offer of `sandbox_search` is the first.
 */
export function agentPrincipalOnRegistration(agentId: string | null | undefined): AgentLocalResourcePrincipal | null {
  return rowFor(agentId)?.principal ?? null;
}

/** The execution kind on the registration, or null when there is none to read. */
export function agentExecutionKindForPrincipal(agentId: string | null | undefined): AgentExecutionKind | null {
  return rowFor(agentId)?.kind ?? null;
}

/**
 * Throw the canonical refusal when this agent has no principal here.
 *
 * For the boundaries whose contract is already an exception. One that returns a
 * verdict object asks for the principal and answers in its own shape, so the
 * refusal stays the caller's to word.
 */
export function assertAgentHasLocalResourcePrincipal(
  agentId: string | null | undefined,
  detail = "has no local memory, workspaces, tools or credentials",
): void {
  if (!agentHasLocalResourcePrincipal(agentId)) {
    throw new Error(`${LOCAL_RESOURCE_PRINCIPAL_DENIAL}: agent "${agentId}" ${detail}`);
  }
}

/** Every agent id with this principal, sorted. */
export function listAgentIdsWithPrincipal(principal: AgentLocalResourcePrincipal): string[] {
  const ids: string[] = [];
  for (const [id, row] of principals().value().rows) {
    if (row.principal === principal) {
      ids.push(id);
    }
  }
  return ids.toSorted();
}

/** Every agent id registered with this execution kind, sorted. */
export function listAgentIdsWithExecutionKind(kind: AgentExecutionKind): string[] {
  const ids: string[] = [];
  for (const [id, row] of principals().value().rows) {
    if (row.kind === kind) {
      ids.push(id);
    }
  }
  return ids.toSorted();
}

/** Prime the principal cache and attach its config-commit listener. */
export function warmAgentLocalResourcePrincipalCache(): void {
  principals().read();
}

/**
 * Drop the cached projection.
 *
 * Called by the writers that change a registration, and by tests that write a
 * fixture and want the next read to be unambiguous.
 */
export function invalidateAgentLocalResourcePrincipalCache(): void {
  principals().invalidate();
}
