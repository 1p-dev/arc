import { resolveAgentLocalResourcePrincipal } from "../agents/policy/local-resource-principal.js";
import type { AccessJson } from "./memory-systems.js";
export type MemorySystemScopePolicy = {
  /** The shared Memory Space is connected to the active project. */
  projectLinked: boolean;
  /** The active project's edge allows agents in that project to contribute. */
  projectWrite: boolean;
  /** The shared Memory Space is available in every project. */
  global: boolean;
  /** The global scope allows every agent to contribute. */
  globalWrite: boolean;
  /**
   * Set when the project-level access comes from a level above
   * (private-repo/1p/plans/projects/sections/07-project-parents.md C4) and no direct link reaches the
   * Space. `projectLinked` and `projectWrite` already include that access, so
   * every clamp below applies to it exactly as to a direct link. Absent or
   * null means the project access, if any, is the project's own.
   */
  inheritedFrom?: { projectId: string; projectName: string; depth: number } | null;
};

export type EffectiveMemorySystemAccess = {
  read: boolean;
  write: boolean;
  search: boolean;
  primaryOwner: boolean;
  legacyNamedOverlay: boolean;
  legacyOwnerOverlay: boolean;
  scope: "primary" | "global" | "project" | "legacy" | "none";
};

export type ResolveMemorySystemAccessInput = {
  agentId?: string;
  spaceKind: "agent" | "shared";
  ownerAgentId: string | null;
  access: AccessJson;
  policy: MemorySystemScopePolicy;
  /**
   * Jail override for pure callers and tests. When omitted, the resolver
   * looks the agent up itself (cached, sync) -- so no call site can forget
   * to pass it, which is how the 2026-07 tool-advertisement bug happened.
   */
  sandboxed?: boolean;
};

export const NO_MEMORY_SYSTEM_SCOPE: MemorySystemScopePolicy = {
  projectLinked: false,
  projectWrite: false,
  global: false,
  globalWrite: false,
  inheritedFrom: null,
};

export type LegacyMemoryAccessUpdateValidation = { ok: true } | { ok: false; code: string; message: string };

/** Retained legacy ACL rows may be edited or removed, never expanded. */
export function validateLegacyMemoryAccessUpdate(input: {
  memoryId: string;
  spaceKind: "agent" | "shared";
  ownerAgentId: string | null;
  current: AccessJson;
  next: AccessJson;
}): LegacyMemoryAccessUpdateValidation {
  const canonicalOwner = input.spaceKind === "agent" ? input.ownerAgentId : null;
  for (const agentId of Object.keys(input.next.agents)) {
    if (agentId === "*" || input.current.agents[agentId]) {
      continue;
    }
    if (canonicalOwner === agentId) {
      continue;
    }
    return {
      ok: false,
      code: "named_access_creation_disabled",
      message: `New per-agent Memory grants are retired; connect shared Memory Space "${input.memoryId}" to a project or global scope instead.`,
    };
  }
  for (const ownerId of input.next.owners) {
    if (input.current.owners.includes(ownerId) || canonicalOwner === ownerId) {
      continue;
    }
    return {
      ok: false,
      code: "owner_access_creation_disabled",
      message: `New legacy Memory owners are retired; connect shared Memory Space "${input.memoryId}" to a project or global scope instead.`,
    };
  }
  if (canonicalOwner && !input.next.owners.includes(canonicalOwner)) {
    return {
      ok: false,
      code: "canonical_owner_required",
      message: `Primary Memory Space "${input.memoryId}" must retain canonical owner ${canonicalOwner}.`,
    };
  }
  return { ok: true };
}

/**
 * Resolve one agent's effective Memory Space rights.
 *
 * Normal scope is structural: a primary follows its owning agent, whilst a
 * shared space follows its project edge or explicit global scope. Existing
 * named access.json rows remain as an additive compatibility overlay. Shared
 * legacy owners retain read/search compatibility, but never gain implicit
 * write. The wildcard row does not create scope.
 */
const NO_MEMORY_SYSTEM_ACCESS: EffectiveMemorySystemAccess = {
  read: false,
  write: false,
  search: false,
  primaryOwner: false,
  legacyNamedOverlay: false,
  legacyOwnerOverlay: false,
  scope: "none",
};

export function resolveMemorySystemAccess(input: ResolveMemorySystemAccessInput): EffectiveMemorySystemAccess {
  const agentId = input.agentId?.trim();
  if (!agentId) {
    return { ...NO_MEMORY_SYSTEM_ACCESS };
  }

  // IMPORTED CLAMP, and it is harder than the sandbox clamp below. A jailed
  // agent still keeps its own primary Memory, because it is ours and it runs
  // here. An agent registered with the `a2a` execution kind runs on ANOTHER
  // instance: it has no primary Memory of ours to keep, and a Memory Space that
  // happens to carry its id as `ownerAgentId` is not evidence that it does --
  // that would hand a remote peer a local memory by naming one. So this denies
  // everything, primary included, and it comes before `primaryOwner` is even
  // computed. Project membership cannot reopen it, because nothing below runs.
  const principal = resolveAgentLocalResourcePrincipal(agentId);
  if (principal === "none") {
    return { ...NO_MEMORY_SYSTEM_ACCESS };
  }

  const primaryOwner = input.spaceKind === "agent" && input.ownerAgentId === agentId;

  // SANDBOX CLAMP. A jailed (customer-facing) agent never inherits project or
  // global scope, nor the legacy owners overlay: honouring intra-instance
  // conveniences from a jail would hand every project-linked internal memory
  // to the public (the same reasoning as jailReadAccess in
  // sandbox-memory-search.ts, which this must stay in agreement with -- see
  // platform-tests/unit/memory-system-effective-access.test.ts). It keeps: its own
  // primary, explicit named grants, and the `*` fallback for
  // `audience: "public"` systems (read/search only, never write).
  const sandboxed = input.sandboxed ?? principal === "sandboxed";
  if (sandboxed && !primaryOwner) {
    const named = input.access.agents[agentId];
    // A named entry DECIDES, even all-false: an explicit `r: false` beats the
    // public `*` fallback (same precedence as jailReadAccess).
    const publicFallback =
      named === undefined && input.access.audience === "public" && input.access.agents["*"]?.r === true;
    // The legacy owners overlay stays readable in the jail (jailReadAccess
    // honours it) but never writable.
    const ownerOverlay = input.access.owners.includes(agentId);
    const read = ownerOverlay || named?.r === true || publicFallback;
    return {
      read,
      write: named?.w === true,
      // Search parity with the jail: sandbox_memory_search searches every
      // system the jail may READ, so search follows read here (an explicit
      // named `s` may narrow it, never widen it).
      search: ownerOverlay || (named !== undefined ? named.s === true : read),
      primaryOwner: false,
      legacyNamedOverlay: named !== undefined && (named.r || named.w || named.s),
      legacyOwnerOverlay: ownerOverlay,
      scope: read || named?.w === true ? "legacy" : "none",
    };
  }

  const sharedGlobal = input.spaceKind === "shared" && input.policy.global;
  const sharedProject = input.spaceKind === "shared" && input.policy.projectLinked;
  const normalReadSearch = primaryOwner || sharedGlobal || sharedProject;
  const normalWrite =
    primaryOwner || (sharedGlobal && input.policy.globalWrite) || (sharedProject && input.policy.projectWrite);

  const named = input.access.agents[agentId];
  const legacyNamedOverlay = named !== undefined && (named.r || named.w || named.s);
  const legacyOwnerOverlay = input.spaceKind === "shared" && input.access.owners.includes(agentId);
  const scope = primaryOwner
    ? "primary"
    : sharedGlobal
      ? "global"
      : sharedProject
        ? "project"
        : legacyNamedOverlay || legacyOwnerOverlay
          ? "legacy"
          : "none";

  return {
    read: normalReadSearch || legacyOwnerOverlay || named?.r === true,
    write: normalWrite || named?.w === true,
    search: normalReadSearch || legacyOwnerOverlay || named?.s === true,
    primaryOwner,
    legacyNamedOverlay,
    legacyOwnerOverlay,
    scope,
  };
}
