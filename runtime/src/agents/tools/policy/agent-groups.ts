import { currentToolNames } from "../../tool-policy-shared.js";
import {
  MAIN_EXTRA_TOOLS,
  COORDINATOR_TOOLS,
  WORKER_TOOLS,
  SUPPORT_TOOLS,
  SANDBOX_BUILTINS,
} from "./agent-groups-access.js";
/**
 * Agent tool groups.
 *
 * Groups are named templates that resolve to a Player One tool config
 * (`{ profile, allow, alsoAllow, deny }`). Assigning an agent to a group is the
 * primary way to scope its tools. Per-agent overrides (alsoAllow/deny on
 * top of the group) let operators add or remove individual tools without
 * leaving the group.
 *
 * Source of truth:
 * - Group definitions live in this file.
 * - Per-agent group + override assignment lives in plugin-state.json
 *   under `toolConfig[agentId]` (see agent-tool-config.ts).
 * - Resolved tool config is written to 1p.json as
 *   `agents.list[i].tools`.
 *
 * Adding a group: add an entry to GROUP_DEFINITIONS. Existing agents in
 * that group automatically pick up the change on the next sweep or
 * config patch.
 */
import { TOOLS_WORKER_TASK } from "./agent-tool-groups.js";
import { currentToolGroupName } from "./former-group-names.js";

/** Identifier for a named tool group. Extend this union when adding a group. */
export type ToolGroup = "main" | "coordinator" | "worker" | "engram" | "support" | "passthrough";

/** Resolved Player One tool config shape written to agents.list[i].tools. */
export type ResolvedToolConfig = {
  profile?: string;
  allow?: string[];
  alsoAllow?: string[];
  deny?: string[];
  sandbox?: {
    tools?: {
      allow?: string[];
      deny?: string[];
    };
  };
};

/** Template definition for a group -- base tool config before per-agent overrides. */
type GroupDefinition = {
  label: string;
  description: string;
  /** Base Player One profile, if any. */
  profile?: string;
  /** Exclusive allowlist. Use this when the group has no base profile. */
  allow?: string[];
  /** Tools added on top of the profile. */
  alsoAllow: string[];
  /** Tools denied. */
  deny: string[];
  /** Optional sandbox policy written to agents.list[].tools.sandbox. */
  sandbox?: {
    tools?: {
      allow?: string[];
      deny?: string[];
    };
  };
  /** Notes surfaced in the UI for operator context. */
  notes?: string;
};

// ── Group catalogue ──────────────────────────────────────────────────

const GROUP_DEFINITIONS: Record<ToolGroup, GroupDefinition> = {
  main: {
    label: "Main",
    description:
      "Operator agent. Full catalogue minus worker task-lifecycle tools (task_claim/complete/fail/submit_plan/log/session_digest).",
    profile: "full",
    alsoAllow: MAIN_EXTRA_TOOLS,
    deny: [...TOOLS_WORKER_TASK],
    notes:
      "Use for the default/main agent. Main keeps debug tools but drops worker task-lifecycle calls that are only meaningful for delegated work.",
  },
  coordinator: {
    label: "Coordinator",
    description:
      "Orchestrates jobs, delegates to workers, manages workspaces and runs. File/shell tools (read/write/edit/apply_patch/exec/process) are loadable on demand via tools_load (exec-approval gated at runtime), not force-loaded. No provisioning.",
    profile: "messaging",
    alsoAllow: COORDINATOR_TOOLS,
    deny: [],
  },
  worker: {
    label: "Worker",
    description:
      "Executes domain work and may start background jobs. Code, file and shell access comes from the coding profile, with workspace, task, communication and job-creator tools.",
    profile: "coding",
    alsoAllow: WORKER_TOOLS,
    deny: [],
  },
  engram: {
    label: "Engram",
    description: "Reserved Memory Space sleep agent. Player One supplies and clamps its complete native tool surface.",
    allow: [],
    alsoAllow: [],
    deny: [],
    notes: "Pinned to the Engram system agent. Stored overrides and dynamic tools cannot widen it.",
  },
  support: {
    label: "Support (public)",
    description:
      "Reduced toolset for customer-facing agents. No shell execution, file mutation, agent/job control or internal search. Non-sandboxed support agents retain caller-scoped exec recovery.",
    // SUPPORT_TOOLS contains at least one core tool (`read`), so Player One
    // treats this as an exclusive allowlist -- anything not listed is
    // implicitly denied (see player-one/src/agents/tool-policy.ts, the
    // "strippedAllowlist" guard). No explicit deny list needed.
    allow: SUPPORT_TOOLS,
    alsoAllow: [],
    deny: [],
    // The SANDBOX floor is the jail-safe SUBSET of SUPPORT_TOOLS: it drops
    // `serve_file` (a host-side tool that takes an arbitrary absolute path with
    // no workspace jail -- see SANDBOX_BUILTINS). `sandbox.tools.allow` is the
    // list the fail-closed invoke gate (isToolReachableBySandboxAgent) reads,
    // so a jailed agent cannot reach serve_file even though non-sandboxed
    // support agents keep it via `allow` above. serve_file is also named in the
    // sandbox deny for explicit intent + defense-in-depth, and so are the
    // support tools the operator ruled off the jail on 2026-10-20 (the list
    // after `skills_load`; the reasons are beside SANDBOX_BUILTINS).
    sandbox: {
      tools: {
        allow: [...SANDBOX_BUILTINS],
        deny: [
          "save_memory",
          "serve_file",
          "oc_resource_status",
          "process",
          "skills_load",
          "operator_notify",
          "timer",
          "onboarding_complete",
        ],
      },
    },
    notes:
      "Support agents should be externally addressable via channels but cannot spawn sub-agents, browse workspaces, use web access, read internal Fold indexes, or read vault secrets. Non-sandboxed support agents can diagnose and stop only their own exec sessions. Sandboxed agents cannot access host process recovery or serve arbitrary host files.",
  },
  passthrough: {
    label: "Passthrough",
    description: "Deny all tools. Used for bare relays with no agent logic.",
    alsoAllow: [],
    deny: ["*"],
  },
};

// ── Public API ───────────────────────────────────────────────────────

/** List all groups for UI display. */
export function listGroups(): Array<{
  id: ToolGroup;
  label: string;
  description: string;
  notes?: string;
}> {
  return (Object.keys(GROUP_DEFINITIONS) as ToolGroup[]).map((id) => {
    const def = GROUP_DEFINITIONS[id];
    return {
      id,
      label: def.label,
      description: def.description,
      ...(def.notes !== undefined && { notes: def.notes }),
    };
  });
}

/**
 * The base profile a group writes to `agents.list[i].tools.profile`, if any.
 * A group is not stored on the agent, so the profile is how a reader of the
 * resolved policy tells which group it came from.
 */
export function profileOfGroup(group: ToolGroup): string | undefined {
  return GROUP_DEFINITIONS[group].profile;
}

/** Return true if `group` is a recognised group id. */
export function isKnownGroup(group: string): group is ToolGroup {
  return Object.prototype.hasOwnProperty.call(GROUP_DEFINITIONS, group);
}

/**
 * A group name that comes from outside this build (a stored override, a save
 * from the web interface, a permission request), as the group it names, or
 * null when it names none. A former name is read as the group it became
 * (`former-group-names.ts`); callers store what this returns, never the name
 * they were given.
 */
export function readToolGroup(name: unknown): ToolGroup | null {
  if (typeof name !== "string") {
    return null;
  }
  const current = currentToolGroupName(name);
  return isKnownGroup(current) ? current : null;
}

/**
 * Resolve a group + per-agent overrides to a concrete tool config ready to
 * persist to 1p.json.
 *
 * Rules:
 * - Start from the group's profile / allow / alsoAllow / deny.
 * - Union operator `alsoAllow` into the resolved allowlist.
 * - Any tool in operator `deny` is removed from allow/alsoAllow AND added to deny.
 * - An operator entry under another spelling of a tool (`judge` for `decide`,
 *   `currentToolName`) is read as the tool's name, so a deny of a retired name
 *   still removes the tool the template grants.
 * - Deduplicate and return.
 *
 * The resolved shape is stable (sorted) so config diffs are minimal.
 */
export function resolveTools(
  group: ToolGroup,
  overrides?: { alsoAllow?: string[]; deny?: string[] },
): ResolvedToolConfig {
  const def = GROUP_DEFINITIONS[group];
  const operatorAllow = currentToolNames(overrides?.alsoAllow ?? []);
  const operatorDeny = currentToolNames(overrides?.deny ?? []);
  const denySet = new Set<string>([...def.deny, ...operatorDeny]);

  const exclusiveAllow = def.allow
    ? Array.from(new Set<string>([...def.allow, ...operatorAllow])).filter((t) => !denySet.has(t))
    : undefined;
  const alsoAllow = def.allow
    ? []
    : Array.from(new Set<string>([...def.alsoAllow, ...operatorAllow])).filter((t) => !denySet.has(t));

  exclusiveAllow?.sort();
  alsoAllow.sort();
  const deny = Array.from(denySet).toSorted();

  const result: ResolvedToolConfig = {};
  if (def.profile) {
    result.profile = def.profile;
  }
  if (exclusiveAllow && exclusiveAllow.length > 0) {
    result.allow = exclusiveAllow;
  }
  if (alsoAllow.length > 0) {
    result.alsoAllow = alsoAllow;
  }
  if (deny.length > 0) {
    result.deny = deny;
  }
  if (def.sandbox?.tools) {
    const sandboxAllow = def.sandbox.tools.allow
      ? Array.from(new Set([...def.sandbox.tools.allow, ...operatorAllow]))
          .filter((t) => !denySet.has(t))
          .toSorted()
      : undefined;
    const sandboxDeny = def.sandbox.tools.deny
      ? Array.from(new Set([...def.sandbox.tools.deny, ...operatorDeny])).toSorted()
      : undefined;
    result.sandbox = {
      tools: {
        ...(sandboxAllow && sandboxAllow.length > 0 ? { allow: sandboxAllow } : {}),
        ...(sandboxDeny && sandboxDeny.length > 0 ? { deny: sandboxDeny } : {}),
      },
    };
  }
  return result;
}

/** Expose the group template for UI preview (without per-agent overrides applied). */
export function getGroupTemplate(group: ToolGroup): ResolvedToolConfig {
  return resolveTools(group);
}

/**
 * Layer dynamic tools onto a resolved config. Dynamic tools are additive:
 * exclusive groups get them in `allow`, profile groups get them in
 * `alsoAllow`, and sandbox mirrors the same allowlist when present. Deny
 * still wins. This keeps the `agent-groups.ts` surface pure (no imports
 * into the dynamic-tools module); the caller passes the names to union in.
 */
export function applyDynamicTools(resolved: ResolvedToolConfig, dynamicToolNames: string[]): ResolvedToolConfig {
  if (dynamicToolNames.length === 0) {
    return resolved;
  }
  const denySet = new Set(resolved.deny ?? []);
  const exclusiveAllow = resolved.allow ? new Set(resolved.allow) : undefined;
  const alsoAllow = new Set(resolved.alsoAllow ?? []);
  const sandboxAllow = resolved.sandbox?.tools?.allow ? new Set(resolved.sandbox.tools.allow) : undefined;
  for (const name of dynamicToolNames) {
    if (denySet.has(name)) {
      continue;
    }
    if (exclusiveAllow) {
      exclusiveAllow.add(name);
    } else {
      alsoAllow.add(name);
    }
    sandboxAllow?.add(name);
  }
  return {
    ...resolved,
    ...(exclusiveAllow ? { allow: Array.from(exclusiveAllow).toSorted() } : {}),
    ...(!exclusiveAllow && alsoAllow.size > 0 ? { alsoAllow: Array.from(alsoAllow).toSorted() } : {}),
    ...(sandboxAllow
      ? {
          sandbox: {
            ...resolved.sandbox,
            tools: {
              ...resolved.sandbox?.tools,
              allow: Array.from(sandboxAllow).toSorted(),
            },
          },
        }
      : {}),
  };
}

/**
 * Return true if two resolved configs are equivalent (order-insensitive).
 * Used by the provisioning sweep to skip unnecessary writes.
 */
export function sameResolvedConfig(a: ResolvedToolConfig, b: ResolvedToolConfig): boolean {
  if ((a.profile ?? "") !== (b.profile ?? "")) {
    return false;
  }
  const key = (xs?: string[]) => JSON.stringify((xs ?? []).slice().toSorted());
  return (
    key(a.allow) === key(b.allow) &&
    key(a.alsoAllow) === key(b.alsoAllow) &&
    key(a.deny) === key(b.deny) &&
    key(a.sandbox?.tools?.allow) === key(b.sandbox?.tools?.allow) &&
    key(a.sandbox?.tools?.deny) === key(b.sandbox?.tools?.deny)
  );
}
