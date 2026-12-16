/**
 * Pure policy for resolving the dynamic Fold sources visible to one
 * context_search call. Database, filesystem and network lookups belong in the
 * caller; this module only combines an already-resolved effective project
 * scope with source/resource facts.
 */

/**
 * How a source reaches the effective project: `direct` through the project's
 * own connection, `inherited` from a parent or grandparent project
 * (private-repo/1p/plans/projects/sections/07-project-parents.md).
 */
export type ContextProjectRelation = "direct" | "inherited";

export type ContextSourcePolicySource = {
  id: string;
  type: string;
  /**
   * The source was added by hand through `fold_sources`, rather than discovered
   * by the catalogue sync. Absent means "assume added by hand": a caller that
   * does not classify its sources gets the behaviour it had before instance
   * projects became connectable.
   */
  custom?: boolean;
  /**
   * The source's Fold endpoint is one this instance registers, so the instance
   * already holds a credential for it (`fold-instance-endpoints.ts`). This is
   * what makes a project on our own Fold connectable without a captured key.
   */
  instanceEndpoint?: boolean;
  /**
   * Whether the row's Fold project still exists, as the availability sweep
   * last found it (#700). Read from the row; nothing here probes Fold. Absent
   * means `ok`, so a caller that does not classify its sources gets the
   * behaviour it had before the column existed.
   */
  availability?: "ok" | "missing" | "unreachable";
};

/** A source explicitly connected to the effective project context. */
export type ProjectContextSourceBinding = {
  sourceId: string;
  relation: ContextProjectRelation;
  /** Absent or 0 for the project's own connection; 1 = parent, 2 = grandparent. */
  depth?: number;
  /** The project above that connects it, for an inherited binding. */
  fromProjectId?: string;
};

export type ContextSourceMemoryBinding = {
  sourceId: string;
  /** The space's registry id, the id its links and search settings name it by. */
  memoryId: string;
  /**
   * What people and refusals call it: the instance's own space's slug, a
   * connected space's title. It orders spaces of one priority, as the slug
   * did when it was the id. Absent: the registry id stands in.
   */
  name?: string;
  /** Its title, as lists show it beside its ref (`memory-space-registry/space-label.ts`). */
  title?: string;
  /** Null means the Memory Space is outside the effective project scope. */
  projectRelation: ContextProjectRelation | null;
  global: boolean;
  readAccess: boolean;
  writeAccess: boolean;
  searchAccess: boolean;
  primaryOwner: boolean;
  legacyNamedOverlay: boolean;
  legacyOwnerOverlay: boolean;
  /** access.json names explicit owners. A legacy engram carries its agent here
   *  even though the row is `space_kind: shared`. */
  ownerScoped: boolean;
  /** access.json audience is `public`, so the Space is offered to everyone. */
  publicAudience: boolean;
  /** Deterministic automatic fan-out order: primary, global, project, legacy. */
  priority: number;
  /**
   * 0 (or absent) unless the Space is reached only from a project above: not
   * direct, not Global, not owned, not a legacy grant. Then 1 = parent.
   */
  inheritedDepth?: number;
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
  /** As on a Memory Space binding: 0 unless reached only from a project above. */
  inheritedDepth?: number;
};

export type ContextSourceSelection =
  | { kind: "automatic" }
  | { kind: "explicit"; sourceIds: readonly string[] }
  | { kind: "management-visible" }
  | { kind: "management-selection"; sourceIds: readonly string[] };

export type ContextSourceRejectionReason =
  | "unknown_source"
  | "unsupported_source_type"
  | "source_not_manageable"
  | "memory_not_in_project"
  | "memory_auto_access_denied"
  | "memory_owned_by_another_agent"
  | "memory_read_access_denied"
  | "workspace_not_in_project"
  | "resource_source_derived"
  | "source_unavailable"
  | "source_not_connected_to_project";

export type ContextSourceRejection = {
  sourceId: string;
  reason: ContextSourceRejectionReason;
  /** Empty today means no direct membership; later it distinguishes inherited ACL failures. */
  projectRelations: ContextProjectRelation[];
};

export type ContextSourceProvenance = {
  via: "project_connection" | "memory" | "workspace" | "management_catalogue" | "instance_catalogue";
  projectRelation: ContextProjectRelation | null;
  /** The project above a source comes from, for a source connection reached only from a parent. */
  fromProjectId?: string;
};

export type EffectiveContextSources = {
  allowedSourceIds: string[];
  /**
   * Automatic selection only: sources this call could reach but left out
   * because their connection is set to be searched only when named. Each is
   * still searchable by naming it in `sources`.
   */
  namedOnlySourceIds?: string[];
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
 * The caller builds this from central project APIs: the project's own edges
 * and, after them, those it inherits from the levels above, each with its
 * depth. Nothing inherited is ever materialised.
 */
export type EffectiveContextProjectScope = {
  projectId: string;
  projectSources: readonly ProjectContextSourceBinding[];
  /**
   * Connections set to be searched only when named (`search_mode = 'named'` in
   * `project_knowledge_settings`, on this project or a level above), keyed as
   * each kind is: Memory Space slug, Workspace id, standalone source id. They
   * stay reachable to an explicit `sources` call; only the automatic fan-out
   * leaves them out. Absent means none.
   */
  namedOnly?: {
    memories: ReadonlySet<string>;
    workspaces: ReadonlySet<string>;
    sources: ReadonlySet<string>;
  };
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
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    out.push(id);
  }
  return out;
}

function uniqueRelations(values: readonly (ContextProjectRelation | null)[]): ContextProjectRelation[] {
  return uniqueInOrder(values.filter((value): value is ContextProjectRelation => value !== null));
}

/**
 * The caller owns this Memory Space: its canonical primary, or a legacy engram
 * whose access.json owners name it. "Ownership also beats membership: an
 * agent's primary Memory Space and canonical Workspace follow that agent"
 * (docs/technical/subsystems/projects.md).
 */
export function memoryBindingOwnedByCaller(binding: MemoryAccessFacts): boolean {
  return binding.primaryOwner || binding.legacyOwnerOverlay;
}

/** What the rules below read of a Memory Space binding: everything but the source it is searched through. */
export type MemoryAccessFacts = Omit<ContextSourceMemoryBinding, "sourceId">;

/**
 * The Space reaches this call at all: through the project (its own link or
 * one from above), a Global link, the caller's ownership, or a legacy grant.
 */
function memoryBindingInScope(binding: MemoryAccessFacts): boolean {
  return (
    binding.projectRelation !== null ||
    binding.global ||
    binding.primaryOwner ||
    binding.legacyNamedOverlay ||
    binding.legacyOwnerOverlay
  );
}

/**
 * Whether a search that names no source would ask this Space, were it
 * searchable: in scope, searchable by the caller, in the automatic set, and
 * not set by the project to be searched only when named (the caller's own is
 * never set aside). The rule `resolveEffectiveContextSources` applies to a
 * Space with a source, for one with none, so a search can say which of the
 * caller's Spaces it could not ask (Frank, 2026-11-20).
 */
export function memoryReachedAutomatically(
  binding: MemoryAccessFacts,
  namedOnlyMemoryIds?: ReadonlySet<string>,
): boolean {
  return (
    memoryBindingInScope(binding) &&
    binding.searchAccess &&
    memoryBindingInAutomaticScope(binding) &&
    (memoryBindingOwnedByCaller(binding) || !namedOnlyMemoryIds?.has(binding.memoryId))
  );
}

/**
 * Whether an automatic fan-out may include this Space.
 *
 * A Space that records owners is that agent's own memory. Project membership
 * says the Space belongs to the project's inventory; it does not make one
 * agent's engram part of every other agent's recall. Genuinely shared Spaces
 * -- no owners, an explicit global connection, a public audience, or a named
 * grant to this caller -- stay in the set. An explicit `sources` pin is
 * unaffected: an agent may still search another agent's memory by asking for
 * it by name (operator ruling, 2026-09-03).
 */
export function memoryBindingInAutomaticScope(binding: MemoryAccessFacts): boolean {
  if (memoryBindingOwnedByCaller(binding)) {
    return true;
  }
  if (binding.global || binding.publicAudience || binding.legacyNamedOverlay) {
    return true;
  }
  return !binding.ownerScoped;
}

/**
 * Whether a project may list this source and connect it.
 *
 * Two kinds qualify. A source added by hand through `fold_sources` is the
 * original kind: somebody entered an endpoint and a project and, for a foreign
 * Fold, captured a credential. A project sitting on one of this instance's own
 * Fold endpoints is the second: the catalogue sync already found it and the
 * instance already holds the endpoint's token, so nothing is left to enter and
 * refusing it only sent people round the houses (the trigger chat of
 * 2026-09-03, where an agent indexed a repository on the tenant's own Fold and
 * could not make `context_search` see it).
 *
 * Everything else -- a row discovered on an endpoint this instance no longer
 * registers -- stays out of the management list, because there is no credential
 * to open it with and no operator decision on record that it belongs here.
 *
 * A row whose Fold project the sweep found MISSING is refused too, whatever
 * kind it is: connecting it can only produce a 404 on every search that
 * includes it (#700). `unreachable` is deliberately not refused -- the project
 * is presumed to be there and the endpoint merely could not be asked, and
 * refusing on an outage would hide half a tenant's sources for a restart.
 *
 * This says nothing about Memory Space or Workspace sources: they are
 * classified before this is consulted and follow their resource's access,
 * ownership over membership, unchanged (issue #688).
 */
export function sourceManageableAsProjectConnection(source: ContextSourcePolicySource): boolean {
  return managementProvenance(source) !== null;
}

/**
 * The KIND test alone: is this the sort of source a project manages, setting
 * aside whether its Fold project is still there.
 *
 * The management list uses this rather than the full predicate, because a
 * source whose project has gone has to stay VISIBLE to be acted on. Hiding it
 * would leave the operator with a row they can neither see nor remove -- which
 * is the state #700 was reported from, one step worse.
 */
export function sourceKindManageableAsProjectConnection(source: ContextSourcePolicySource): boolean {
  return managementProvenance({ ...source, availability: "ok" }) !== null;
}

/**
 * How a management listing describes a connectable source. `instance_catalogue`
 * takes precedence because "a project on this instance's own Fold" is the more
 * specific fact and the one a caller acts on; the project relation travels
 * beside it, so "connected" is still answered.
 */
function managementProvenance(source: ContextSourcePolicySource): "management_catalogue" | "instance_catalogue" | null {
  if (source.availability === "missing") {
    return null;
  }
  if (source.instanceEndpoint === true) {
    return "instance_catalogue";
  }
  return source.custom === false ? null : "management_catalogue";
}

/**
 * The automatic fan-out order before the source ceiling. Within one level it
 * is today's order: Memory Spaces by priority, then connected Fold sources,
 * then Workspaces. Levels run nearest first: the project's own and Global
 * sources (depth 0), then the parent's, then the grandparent's, so a parent
 * with many sources cannot push the project's own out from under the ceiling
 * (private-repo/1p/plans/projects/sections/07-project-parents.md, search order). With no parent every
 * binding is depth 0 and the order is exactly what it always was.
 */
function automaticCandidates(input: ResolveEffectiveContextSourcesInput): string[] {
  const named = input.projectScope?.namedOnly;
  const connected = (input.projectScope?.projectSources ?? []).filter(
    (binding) => !named?.sources.has(binding.sourceId),
  );
  const memories = input.memoryBindings
    // The caller's own Space is never set aside: it is searched on every call.
    .filter((binding) => memoryBindingOwnedByCaller(binding) || !named?.memories.has(binding.memoryId))
    .filter((binding) => binding.searchAccess && memoryBindingInAutomaticScope(binding))
    .toSorted(
      (left, right) =>
        left.priority - right.priority ||
        (left.name ?? left.memoryId).localeCompare(right.name ?? right.memoryId) ||
        left.memoryId.localeCompare(right.memoryId) ||
        left.sourceId.localeCompare(right.sourceId),
    );
  const workspaces = input.workspaceBindings
    .filter((binding) => binding.owner || !named?.workspaces.has(binding.workspaceId))
    .filter((binding) => binding.readAccess)
    .toSorted(
      (left, right) =>
        left.priority - right.priority ||
        left.workspaceId.localeCompare(right.workspaceId) ||
        left.sourceId.localeCompare(right.sourceId),
    );
  const depths = [
    ...new Set([
      0,
      ...memories.map((binding) => binding.inheritedDepth ?? 0),
      ...connected.map((binding) => binding.depth ?? 0),
      ...workspaces.map((binding) => binding.inheritedDepth ?? 0),
    ]),
  ].toSorted((left, right) => left - right);
  return uniqueInOrder(
    depths.flatMap((depth) => [
      ...memories.filter((binding) => (binding.inheritedDepth ?? 0) === depth).map((binding) => binding.sourceId),
      ...connected.filter((binding) => (binding.depth ?? 0) === depth).map((binding) => binding.sourceId),
      ...workspaces.filter((binding) => (binding.inheritedDepth ?? 0) === depth).map((binding) => binding.sourceId),
    ]),
  );
}

/**
 * The sources an automatic call left out only because their connection is set
 * to be searched when named: each one that a named call would reach, and that
 * the automatic set does not already hold through another path.
 */
function namedOnlySourceIds(input: ResolveEffectiveContextSourcesInput, allowed: readonly string[]): string[] {
  const named = input.projectScope?.namedOnly;
  if (!named) {
    return [];
  }
  const searched = new Set(allowed);
  const out: string[] = [];
  for (const binding of input.projectScope?.projectSources ?? []) {
    if (named.sources.has(binding.sourceId)) {
      out.push(binding.sourceId);
    }
  }
  for (const binding of input.memoryBindings) {
    if (
      named.memories.has(binding.memoryId) &&
      !memoryBindingOwnedByCaller(binding) &&
      binding.readAccess &&
      (binding.projectRelation !== null || binding.global)
    ) {
      out.push(binding.sourceId);
    }
  }
  for (const binding of input.workspaceBindings) {
    if (
      named.workspaces.has(binding.workspaceId) &&
      !binding.owner &&
      binding.readAccess &&
      (binding.projectRelation !== null || binding.global)
    ) {
      out.push(binding.sourceId);
    }
  }
  const candidates = uniqueInOrder(out).filter((sourceId) => !searched.has(sourceId));
  if (candidates.length === 0) {
    return [];
  }
  // Every advertised named-only source must pass explicit selection too, so
  // deleted, non-fold or resource-shadowed rows are never listed as searchable
  // and then refused when passed in `sources`.
  return resolveEffectiveContextSources({
    ...input,
    selection: { kind: "explicit", sourceIds: candidates },
  }).allowedSourceIds;
}

function projectSourceBinding(
  scope: EffectiveContextProjectScope | undefined,
  sourceId: string,
): ProjectContextSourceBinding | null {
  return scope?.projectSources.find((binding) => binding.sourceId === sourceId) ?? null;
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
export function resolveEffectiveContextSources(input: ResolveEffectiveContextSourcesInput): EffectiveContextSources {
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
      const scopedBindings = memoryBindings.filter(memoryBindingInScope);
      const relations = uniqueRelations(scopedBindings.map((binding) => binding.projectRelation));
      if (scopedBindings.length === 0) {
        rejected.push({ sourceId, reason: "memory_not_in_project", projectRelations: [] });
        continue;
      }
      // The automatic-scope rule is applied here too, not only when building
      // the candidate list: a project_fold_sources row naming the same source
      // must not be a second way into another agent's engram.
      const permitted = scopedBindings.find((binding) =>
        explicitRead ? binding.readAccess : binding.searchAccess && memoryBindingInAutomaticScope(binding),
      );
      if (!permitted) {
        const ownedElsewhere =
          !explicitRead &&
          scopedBindings.some((binding) => binding.searchAccess && !memoryBindingInAutomaticScope(binding));
        rejected.push({
          sourceId,
          reason: ownedElsewhere
            ? "memory_owned_by_another_agent"
            : explicitRead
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

    const binding = projectSourceBinding(input.projectScope, sourceId);
    const relation = binding?.relation ?? null;
    if (management) {
      // The connectable catalogue: what this project may list and tick. Being
      // in it does not make a source effective -- that still takes a persisted
      // project edge, which `relation` reports.
      const via = managementProvenance(source);
      if (!via) {
        rejected.push({
          sourceId,
          // Two different refusals, and the difference is the whole point: one
          // says "not the kind of source a project manages", the other says
          // "this source's Fold project is gone".
          reason: source.availability === "missing" ? "source_unavailable" : "source_not_manageable",
          projectRelations: relation ? [relation] : [],
        });
        continue;
      }
      allow(allowedSourceIds, provenance, sourceId, { via, projectRelation: relation });
      continue;
    }
    if (relation) {
      allow(allowedSourceIds, provenance, sourceId, {
        via: "project_connection",
        projectRelation: relation,
        ...(relation === "inherited" && binding?.fromProjectId ? { fromProjectId: binding.fromProjectId } : {}),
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
    ...(input.selection.kind === "automatic"
      ? { namedOnlySourceIds: namedOnlySourceIds(input, allowedSourceIds) }
      : {}),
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
