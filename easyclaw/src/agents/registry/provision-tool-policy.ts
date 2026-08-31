/**
 * Tool policy for provisioning: which group an agent's role defaults to, what
 * the boot sweep is allowed to change, and the runtime tools an ordinary agent
 * always keeps.
 *
 * Split verbatim out of `provision.ts` (chunk 13). Bodies are unchanged; the
 * only additions are the imports this file needs and the `export` keyword on
 * the constants `provision.ts` and `agent-entry-canon.ts` still read.
 */
import * as fs from "fs/promises";
import * as path from "path";

import { composeAgentsIntoConfig, mutateConfigFile, SKIP_WRITE } from "../../config/mutate.js";
import { easyStatePath, easyWorkspaceDir, resolveEasyConfigPath } from "../../canon/paths.js";
import {
} from "./agent-workspace.js";
import {
  type AgentRole,
} from "./agent-workspace-bootstrap.js";
import {
} from "../prompt-config/config.js";
import { getAgentVoiceConfig, setAgentVoiceConfig } from "../../voice/config.js";
import { ensureAuthProfileSymlink, isAuthSingleStore } from "../auth-profiles/symlinks.js";
import {
  applyDynamicTools,
  resolveTools,
  sameResolvedConfig,
  type ResolvedToolConfig,
  type ToolGroup,
} from "../tools/policy/agent-groups.js";
import { getAgentToolConfig } from "../tools/registry/agent-tool-config.js";
import { getTaggedLogger } from "../../logging/tagged-log.js";
import { listToolsForAgent } from "../tools/dynamic/catalogue.js";
import { type AgentProfile, BUILTIN_PROFILES } from "./builtin-profiles.js";
import { ENGRAM_AGENT_ID } from "../policy/system-agents.js";
// The plugin-sdk alias for `writeAgentProfile`; gateway code uses the real name.
import { writeAgentProfile } from "../agent-registry.js";
import type { ProvisionLogger } from "./provision-types.js";

const TOOLS_LOAD_NAME = "tools_load";
const TEAMMATE_TOOL_NAME = "teammate";

/**
 * Legacy worker tool list -- kept as a re-export for code that imports
 * WORKER_PLUGIN_TOOLS directly (e.g. debugger provisioning). New code
 * should resolve via `resolveTools("worker")` instead.
 */
export const WORKER_PLUGIN_TOOLS = (() => {
  const cfg = resolveTools("worker");
  return cfg.alsoAllow ?? [];
})();

/**
 * Map a role to its default group. Sandbox takes absolute precedence:
 * a sandboxed agent is ALWAYS the support group, regardless of role
 * inference. This is the single most load-bearing check in the sweep --
 * without it, the worker inference rewrites a sandboxed agent's tool
 * set on every boot, broadening its surface to things like
 * workspace_delete / oc_sessions_spawn.
 */
const KNOWN_AGENT_ROLES: ReadonlySet<string> = new Set<AgentRole>([
  "worker",
  "coordinator",
  "engram",
  "passthrough",
]);

/**
 * Agents whose unrecognised role has already been logged this process. One
 * line per agent, not per call: tool resolution runs on every boot sweep and
 * every `agent.tools.set`, and a misconfigured agent must not flood the
 * journal with the same sentence (#574, operator: "log it when it happens").
 */
const warnedUnknownRoles = new Set<string>();

/** @internal -- tests only. */
export function _resetUnknownRoleWarningsForTests(): void {
  warnedUnknownRoles.clear();
}

function defaultGroupForRole(role: AgentRole, isDefault: boolean, isSandbox: boolean, agentId?: string): ToolGroup {
  if (isSandbox) return "support";
  if (isDefault) return "main";
  if (agentId === "engram") return "engram";
  if (role === "coordinator") return "coordinator";
  if (role === "passthrough") return "passthrough";
  // Anything else lands on worker. A role the type does not admit can still
  // arrive at runtime -- from a stored config written by an older build, or a
  // caller passing a tool-group name where a role belongs -- and it used to
  // be treated as worker in silence. The fallback stays, by ruling; it now
  // says so once.
  if (!KNOWN_AGENT_ROLES.has(role as string)) {
    const key = agentId ?? "<no agent id>";
    if (!warnedUnknownRoles.has(key)) {
      warnedUnknownRoles.add(key);
      getTaggedLogger("agent-provision").warn(
        { evt: "unknown-agent-role", agent: key, role: String(role), resolvedAs: "worker" },
        "role is not a known AgentRole (worker, coordinator, engram, passthrough); resolving its tools as worker",
      );
    }
  }
  return "worker";
}

/**
 * Resolve the effective tool config for an agent by layering operator
 * overrides on top of the group template. Falls back to the role default
 * when no operator config exists. `isSandbox` pins the group to `support`.
 *
 * Exported as THE single resolution path: the boot sweep (below), the
 * agent.tools.set RPC (agent-tools-rpc.ts), and any future writer must all
 * resolve through here so dynamic tools (`applyDynamicTools`) and the sandbox
 * support-group pin can never be dropped by a parallel implementation.
 */
export function resolveAgentTools(
  agentId: string,
  role: AgentRole,
  isDefault: boolean,
  isSandbox: boolean = false,
): ResolvedToolConfig {
  // Sandbox is non-negotiable: ALWAYS support group, no stored overrides.
  // An operator cannot widen a sandboxed agent's surface via the tool
  // config UI or site_admin. The support group's explicit allow/deny lists
  // are the ceiling, not the floor.
  if (isSandbox) {
    const base = resolveTools("support");
    // EasyClaw's construction pipeline INTERSECTS the top-level allow
    // (agentPolicy step) with the jail policy (the "sandbox tools.allow"
    // step) -- see applyToolPolicyPipeline in easyclaw pi-tools.ts. Jail
    // floor names missing from the top-level allow (sandbox_search,
    // sandbox_skills_load -- in SANDBOX_BUILTINS but not SUPPORT_TOOLS)
    // are therefore stripped at construction even though the fail-closed
    // invoke gate (isToolReachableBySandboxAgent) permits them. Union the
    // jail allow into the exclusive allow so construction and dispatch
    // agree; the jail deny (serve_file) still wins in the sandbox step
    // and the invoke gate, so this widens nothing.
    const jailAllow = base.sandbox?.tools?.allow ?? [];
    if (jailAllow.length > 0) {
      base.allow = Array.from(new Set([...(base.allow ?? []), ...jailAllow])).sort();
    }
    const dynamicNames = listToolsForAgent(agentId, "support");
    return applyDynamicTools(base, dynamicNames);
  }
  // Engram is a reserved system agent. Its exact run-scoped wrapper surface
  // cannot be widened by stored overrides or dynamic tools.
  if (agentId === "engram" || role === "engram") {
    return resolveTools("engram");
  }
  const stored = getAgentToolConfig(agentId);
  const group: ToolGroup = stored?.group ?? defaultGroupForRole(role, isDefault, false, agentId);
  const overrides = stored
    ? { alsoAllow: stored.alsoAllow, deny: stored.deny }
    : undefined;
  const base = resolveTools(group, overrides);
  const dynamicNames = listToolsForAgent(agentId, group);
  return applyDynamicTools(base, dynamicNames);
}

/** A deliberately hand-authored restricted policy that is not represented by
 * the named tool groups. Sandboxed agents are always pinned to Support.
 *
 * Two shapes qualify, for the same reason: no group template emits them for a
 * non-sandboxed agent, so the sweep finding one means an operator wrote it.
 *
 *  - `profile: "minimal"` -- not emitted by any template at all.
 *  - a top-level `allow` with no `profile` -- an exclusive allowlist. The only
 *    group that emits a bare `allow` is `support`, and resolveAgentTools reaches
 *    it only when isSandbox; every other group emits `profile` + `alsoAllow`.
 *
 * The second was missing, and the sweep rewrote a hand-authored
 * `{"tools":{"allow":["read"]}}` into a coding profile plus a 104-name
 * alsoAllow 40 seconds after boot, which is how #339's live test came to be
 * run against a policy nobody wrote (#588). An operator's exclusive allowlist
 * is the most restrictive thing they can express; losing it silently at boot
 * is the worst direction for that mistake to go.
 */
export function isRetainedAgentToolPolicy(
  tools: ResolvedToolConfig,
  agentId: string,
  isSandbox: boolean,
): boolean {
  // `support` is the one template that emits a bare `allow`, and a non-sandboxed
  // agent can be carrying one left over from when it WAS sandboxed. That is a
  // resolved policy, not an authored one, so it stays sweepable; otherwise
  // un-sandboxing an agent would strand it on the support surface for ever.
  const isSupportResolved = sameResolvedConfig(tools, resolveTools("support"));
  const handAuthored =
    tools.profile === "minimal" ||
    (!tools.profile && Array.isArray(tools.allow) && tools.allow.length > 0 && !isSupportResolved);
  return handAuthored && !isSandbox && agentId !== "passthrough" && agentId !== ENGRAM_AGENT_ID;
}

/**
 * Restore the progressive-disclosure entry point without changing a
 * hand-authored agent contract. In particular, `profile: "minimal"` is an
 * explicit restricted policy, not a stale worker profile to replace.
 */
export function ensureOrdinaryAgentRuntimeTools(
  tools: ResolvedToolConfig,
  agentId: string,
  isSandbox: boolean,
): ResolvedToolConfig {
  if (
    !agentId ||
    isSandbox ||
    agentId === "passthrough" ||
    agentId === ENGRAM_AGENT_ID ||
    tools.deny?.includes("*")
  ) {
    return tools;
  }

  const key = Array.isArray(tools.allow) ? "allow" : "alsoAllow";
  const required = [TOOLS_LOAD_NAME];
  // Exclusive allowlists represent public/support agents. They keep team chat
  // out unless it was explicitly granted; profile-backed internal agents must
  // always be able to answer an accepted A2A request.
  if (!tools.allow || tools.allow.includes(TEAMMATE_TOOL_NAME)) {
    required.push(TEAMMATE_TOOL_NAME);
  }
  const current = tools[key] ?? [];
  const missing = required.filter((name) => !current.includes(name));
  const next = missing.length === 0 ? current : [...current, ...missing];
  const requiredSet = new Set(required);
  const nextDeny = tools.deny?.filter((name) => !requiredSet.has(name));
  const changed = next !== current || nextDeny?.length !== tools.deny?.length;
  if (!changed) return tools;

  return {
    ...tools,
    [key]: next,
    ...(nextDeny ? { deny: nextDeny } : {}),
  };
}

/**
 * Provisioning view over `BUILTIN_PROFILES` — the subset that needs an
 * on-disk workspace + openclaw.json entry spun up at plugin boot.
 *
 * Source of truth for the agent data is the gateway's
 * `agents/registry/builtin-profiles.ts` — provisioning
 * fields (description, avatarAsset, emoji, voice) live on `AgentProfile`
 * alongside the runtime routing fields (capabilities, strengths,
 * antiPatterns, preloadSkills). This file just narrows the shape down
 * to what `ensureCoreAgents` needs and filters to profiles that carry
 * an `avatarAsset` (the marker that means "please provision this").
 *
 * The `main` agent is provisioned by EasyClaw itself via its
 * `default: true` slot and so does not carry an avatarAsset in the
 * registry — that's why it falls out of this list naturally.
 *
 * **Post-Forge-redesign scope**: fresh installs get `coordinator`,
 * `passthrough`, and a lightweight `general` worker. Every specialist
 * (coder / writer / designer / researcher / sysadmin / debugger / etc.)
 * moved to template packs under `easyclaw/assets/templates/packs/<id>/` -- operators
 * pick them up from the Forge catalogue when needed rather than getting
 * them by default. `general` stays core so basic throwaway tasks have a
 * place to go without burning main's heavy context.
 *
 * On upgrades: existing installs keep their already-provisioned specialists
 * untouched. The non-core agent sweep (`resolveAgentTools` loop below) still
 * resolves tools / groups / skills for them using stored config, so they
 * continue working exactly as before. The only behavioural change is that
 * fresh installs no longer get them out of the box.
 */
