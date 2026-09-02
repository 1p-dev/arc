/**
 * Pure policy for resolving the dynamic Fold sources visible to one
 * context_search call. Database, filesystem and network lookups belong in the
 * caller; this module only combines an already-resolved effective project
 * scope with source/resource facts.
 */

export type ContextProjectRelation = "direct" | "inherited";

export type ContextSourcePolicySource = {
  id: string;
  type: string;
};

/** A source explicitly connected to the effective project context. */
export type ProjectContextSourceBinding = {
  sourceId: string;
  relation: ContextProjectRelation;
};

export type ContextSourceMemoryBinding = {
  sourceId: string;
  memoryId: string;
  /** Null means the Memory Space is outside the effective project scope. */
  projectRelation: ContextProjectRelation | null;
  global: boolean;
  readAccess: boolean;
  writeAccess: boolean;
  searchAccess: boolean;
  primaryOwner: boolean;
  legacyNamedOverlay: boolean;
  legacyOwnerOverlay: boolean;
  /** Deterministic automatic fan-out order: primary, global, project, legacy. */
  priority: number;
};

export type ContextSourceWorkspaceBinding = {
  sourceId: string;
  workspaceId: string;
  /** Null means the Workspace is outside the effective project scope. */
  projectRelation: ContextProjectRelation | null;
  global: boolean;
  readAccess: boolean;
  writeAccess: boolean;
  owner: boolean;
  priority: number;
};

export type ContextSourceSelection =
  | { kind: "automatic" }
  | { kind: "explicit"; sourceIds: readonly string[] }
  | { kind: "management-visible" }
  | { kind: "management-selection"; sourceIds: readonly string[] };

export type ContextSourceRejectionReason =
  | "unknown_source"
  | "unsupported_source_type"
  | "memory_not_in_project"
  | "memory_auto_access_denied"
  | "memory_read_access_denied"
  | "workspace_not_in_project"
  | "resource_source_derived"
  | "source_not_connected_to_project";

export type ContextSourceRejection = {
  sourceId: string;
  reason: ContextSourceRejectionReason;
  /** Empty today means no direct membership; later it distinguishes inherited ACL failures. */
  projectRelations: ContextProjectRelation[];
};

export type ContextSourceProvenance = {
  via: "project_connection" | "memory" | "workspace" | "management_catalogue";
  projectRelation: ContextProjectRelation | null;
};

export type EffectiveContextSources = {
  allowedSourceIds: string[];
  provenance: Record<string, ContextSourceProvenance>;
  rejected: ContextSourceRejection[];
  usableDynamicSource: boolean;
  diagnostics: {
    candidateCount: number;
    memoryScopedCandidateCount: number;
    workspaceScopedCandidateCount: number;
  };
};

/**
 * The caller builds this from central project APIs. Today those APIs return the
 * selected project's direct edges; future hierarchy support can return
 * inherited edges without changing or materialising anything in this policy.
 */
export type EffectiveContextProjectScope = {
  projectId: string;
  projectSources: readonly ProjectContextSourceBinding[];
};

export type ResolveEffectiveContextSourcesInput = {
  sources: readonly ContextSourcePolicySource[];
  projectScope?: EffectiveContextProjectScope;
  memoryBindings: readonly ContextSourceMemoryBinding[];
  workspaceBindings: readonly ContextSourceWorkspaceBinding[];
  selection: ContextSourceSelection;
};

function uniqueInOrder<T extends string>(ids: readonly T[]): T[] {
  const seen = new Set<T>();
  const out: T[] = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function uniqueRelations(
  values: readonly (ContextProjectRelation | null)[],
): ContextProjectRelation[] {
  return uniqueInOrder(values.filter((value): value is ContextProjectRelation => value !== null));
}

function automaticCandidates(input: ResolveEffectiveContextSourcesInput): string[] {
  const connected = input.projectScope?.projectSources.map((binding) => binding.sourceId) ?? [];
  const memories = input.memoryBindings
    .filter((binding) => binding.searchAccess)
    .sort((left, right) =>
      left.priority - right.priority ||
      left.memoryId.localeCompare(right.memoryId) ||
      left.sourceId.localeCompare(right.sourceId),
    )
    .map((binding) => binding.sourceId);
  const workspaces = input.workspaceBindings
    .filter((binding) => binding.readAccess)
    .sort((left, right) =>
      left.priority - right.priority ||
      left.workspaceId.localeCompare(right.workspaceId) ||
      left.sourceId.localeCompare(right.sourceId),
    )
    .map((binding) => binding.sourceId);
  return uniqueInOrder([...memories, ...connected, ...workspaces]);
}

function projectSourceRelation(
  scope: EffectiveContextProjectScope | undefined,
  sourceId: string,
): ContextProjectRelation | null {
  return scope?.projectSources.find((binding) => binding.sourceId === sourceId)?.relation ?? null;
}

function allow(
  allowedSourceIds: string[],
  provenance: Record<string, ContextSourceProvenance>,
  sourceId: string,
  value: ContextSourceProvenance,
): void {
  allowedSourceIds.push(sourceId);
  provenance[sourceId] = value;
}

/**
 * Resolve sources for runtime search or current-project management.
 *
 * Resource classification is strict: a Fold source backing any registered
 * Memory Space follows Memory Space project/ACL rules, even if a stale project
 * connection or Workspace happens to reference the same source. Workspace
 * rules apply next. Only sources with neither binding are ordinary catalogue
 * sources managed through project Fold-source connections.
 */
export function resolveEffectiveContextSources(
  input: ResolveEffectiveContextSourcesInput,
): EffectiveContextSources {
  const sourceById = new Map(input.sources.map((source) => [source.id, source]));
  const memoriesBySource = new Map<string, ContextSourceMemoryBinding[]>();
  for (const binding of input.memoryBindings) {
    const bindings = memoriesBySource.get(binding.sourceId) ?? [];
    bindings.push(binding);
    memoriesBySource.set(binding.sourceId, bindings);
  }
  const workspacesBySource = new Map<string, ContextSourceWorkspaceBinding[]>();
  for (const binding of input.workspaceBindings) {
    const bindings = workspacesBySource.get(binding.sourceId) ?? [];
    bindings.push(binding);
    workspacesBySource.set(binding.sourceId, bindings);
  }

  const candidates = uniqueInOrder(
    input.selection.kind === "automatic"
      ? automaticCandidates(input)
      : input.selection.kind === "management-visible"
        ? input.sources.map((source) => source.id)
        : input.selection.sourceIds,
  );
  const management = input.selection.kind.startsWith("management-");
  const explicitRead = input.selection.kind !== "automatic";

  const allowedSourceIds: string[] = [];
  const provenance: Record<string, ContextSourceProvenance> = {};
  const rejected: ContextSourceRejection[] = [];
  let memoryScopedCandidateCount = 0;
  let workspaceScopedCandidateCount = 0;

  for (const sourceId of candidates) {
    const source = sourceById.get(sourceId);
    if (!source) {
      rejected.push({ sourceId, reason: "unknown_source", projectRelations: [] });
      continue;
    }
    if (source.type !== "fold") {
      rejected.push({ sourceId, reason: "unsupported_source_type", projectRelations: [] });
      continue;
    }

    const memoryBindings = memoriesBySource.get(sourceId);
    if (memoryBindings?.length) {
      memoryScopedCandidateCount++;
      if (management) {
        rejected.push({ sourceId, reason: "resource_source_derived", projectRelations: [] });
        continue;
      }
      const scopedBindings = memoryBindings.filter(
        (binding) =>
          binding.projectRelation !== null ||
          binding.global ||
          binding.primaryOwner ||
          binding.legacyNamedOverlay ||
          binding.legacyOwnerOverlay,
      );
      const relations = uniqueRelations(
        scopedBindings.map((binding) => binding.projectRelation),
      );
      if (scopedBindings.length === 0) {
        rejected.push({ sourceId, reason: "memory_not_in_project", projectRelations: [] });
        continue;
      }
      const permitted = scopedBindings.find((binding) =>
        explicitRead ? binding.readAccess : binding.searchAccess,
      );
      if (!permitted) {
        rejected.push({
          sourceId,
          reason: explicitRead
            ? "memory_read_access_denied"
            : "memory_auto_access_denied",
          projectRelations: relations,
        });
        continue;
      }
      allow(allowedSourceIds, provenance, sourceId, {
        via: "memory",
        projectRelation: permitted.projectRelation,
      });
      continue;
    }

      const workspaceBindings = workspacesBySource.get(sourceId);
    if (workspaceBindings?.length) {
      workspaceScopedCandidateCount++;
      if (management) {
        rejected.push({ sourceId, reason: "resource_source_derived", projectRelations: [] });
        continue;
      }
      const scopedBindings = workspaceBindings.filter(
        (binding) => binding.projectRelation !== null || binding.global || binding.owner,
      );
      if (scopedBindings.length === 0) {
        rejected.push({ sourceId, reason: "workspace_not_in_project", projectRelations: [] });
        continue;
      }
      const permitted = scopedBindings.find((binding) => binding.readAccess);
      if (!permitted) {
        rejected.push({ sourceId, reason: "workspace_not_in_project", projectRelations: [] });
        continue;
      }
      allow(allowedSourceIds, provenance, sourceId, {
        via: "workspace",
        projectRelation: permitted.projectRelation,
      });
      continue;
    }

    const relation = projectSourceRelation(input.projectScope, sourceId);
    if (relation) {
      allow(allowedSourceIds, provenance, sourceId, {
        via: "project_connection",
        projectRelation: relation,
      });
      continue;
    }
    if (management) {
      // Ordinary registered sources are the connectable catalogue. This does
      // not make them effective until management persists a project edge.
      allow(allowedSourceIds, provenance, sourceId, {
        via: "management_catalogue",
        projectRelation: null,
      });
      continue;
    }
    rejected.push({
      sourceId,
      reason: "source_not_connected_to_project",
      projectRelations: [],
    });
  }

  return {
    allowedSourceIds,
    provenance,
    rejected,
    usableDynamicSource: allowedSourceIds.length > 0,
    diagnostics: {
      candidateCount: candidates.length,
      memoryScopedCandidateCount,
      workspaceScopedCandidateCount,
    },
  };
}
