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
};

export const NO_MEMORY_SYSTEM_SCOPE: MemorySystemScopePolicy = {
  projectLinked: false,
  projectWrite: false,
  global: false,
  globalWrite: false,
};

export type LegacyMemoryAccessUpdateValidation =
  | { ok: true }
  | { ok: false; code: string; message: string };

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
    if (agentId === "*" || input.current.agents[agentId]) continue;
    if (canonicalOwner === agentId) continue;
    return {
      ok: false,
      code: "named_access_creation_disabled",
      message: `New per-agent Memory grants are retired; connect shared Memory Space "${input.memoryId}" to a project or global scope instead.`,
    };
  }
  for (const ownerId of input.next.owners) {
    if (input.current.owners.includes(ownerId) || canonicalOwner === ownerId) continue;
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
export function resolveMemorySystemAccess(
  input: ResolveMemorySystemAccessInput,
): EffectiveMemorySystemAccess {
  const agentId = input.agentId?.trim();
  if (!agentId) {
    return {
      read: false,
      write: false,
      search: false,
      primaryOwner: false,
      legacyNamedOverlay: false,
      legacyOwnerOverlay: false,
      scope: "none",
    };
  }

  const primaryOwner =
    input.spaceKind === "agent" && input.ownerAgentId === agentId;
  const sharedGlobal = input.spaceKind === "shared" && input.policy.global;
  const sharedProject =
    input.spaceKind === "shared" && input.policy.projectLinked;
  const normalReadSearch = primaryOwner || sharedGlobal || sharedProject;
  const normalWrite =
    primaryOwner ||
    (sharedGlobal && input.policy.globalWrite) ||
    (sharedProject && input.policy.projectWrite);

  const named = input.access.agents[agentId];
  const legacyNamedOverlay =
    named !== undefined && (named.r || named.w || named.s);
  const legacyOwnerOverlay =
    input.spaceKind === "shared" && input.access.owners.includes(agentId);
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
