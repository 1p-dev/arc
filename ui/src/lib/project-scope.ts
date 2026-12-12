export const SELECTED_PROJECT_STORAGE_KEY = "aa:selectedProjectId";
export const PROJECT_SCOPE_STORAGE_KEY = "aa:projectScope";
export const ALL_PROJECTS_SCOPE_SENTINEL = "__all_projects__";

export type ConcreteProjectScope = {
  kind: "project";
  projectId: string;
};

export type ResolvedProjectScope =
  | ConcreteProjectScope
  | { kind: "allProjects" };

export type ProjectScope =
  | ResolvedProjectScope
  | { kind: "unresolved" };

export type PersistedProjectScopeState = {
  scope: ResolvedProjectScope;
  lastProjectId: string;
};

function usableProjectId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export function readPersistedProjectScope(
  defaultProjectId: string,
  storage: Pick<Storage, "getItem"> = localStorage,
): PersistedProjectScopeState {
  try {
    const storedLastProjectId = storage.getItem(SELECTED_PROJECT_STORAGE_KEY);
    const lastProjectId = usableProjectId(storedLastProjectId)
      ? storedLastProjectId
      : defaultProjectId;
    const storedScope = storage.getItem(PROJECT_SCOPE_STORAGE_KEY);
    if (storedScope === ALL_PROJECTS_SCOPE_SENTINEL) {
      return { scope: { kind: "allProjects" }, lastProjectId };
    }
    if (usableProjectId(storedScope)) {
      return {
        scope: { kind: "project", projectId: storedScope },
        lastProjectId: storedScope,
      };
    }
    if (usableProjectId(storedLastProjectId)) {
      return {
        scope: { kind: "project", projectId: storedLastProjectId },
        lastProjectId: storedLastProjectId,
      };
    }
    return {
      scope: { kind: "allProjects" },
      lastProjectId,
    };
  } catch {
    return {
      scope: { kind: "allProjects" },
      lastProjectId: defaultProjectId,
    };
  }
}

export function writePersistedProjectScope(
  state: PersistedProjectScopeState,
  storage: Pick<Storage, "setItem"> = localStorage,
): void {
  try {
    storage.setItem(SELECTED_PROJECT_STORAGE_KEY, state.lastProjectId);
    storage.setItem(
      PROJECT_SCOPE_STORAGE_KEY,
      state.scope.kind === "allProjects"
        ? ALL_PROJECTS_SCOPE_SENTINEL
        : state.scope.projectId,
    );
  } catch {
    // Storage can be unavailable in private/restricted browser contexts.
  }
}

export type ProjectScopeRouteSeed = ResolvedProjectScope;

/**
 * Read the project intent carried by routes that historically owned it.
 * A concrete by-project path is more specific than its query string. Search
 * spends `scope` on its result-type filter, so its compatibility key is
 * `projects=all` instead.
 */
export function projectScopeRouteSeed(
  pathname: string,
  search: string,
): ProjectScopeRouteSeed | null {
  const projectPathMatch =
    /^\/manage\/active-agents\/by-project\/([^/]+)(?:\/|$)/.exec(pathname);
  if (projectPathMatch) {
    try {
      const projectId = decodeURIComponent(projectPathMatch[1]);
      if (usableProjectId(projectId)) {
        return { kind: "project", projectId };
      }
    } catch {
      // A malformed encoded id carries no usable project intent.
    }
    return null;
  }

  const params = new URLSearchParams(search);
  const isSearchRoute = pathname === "/search" || pathname.startsWith("/search/");
  const allProjects = isSearchRoute
    ? params.get("projects") === "all"
    : params.get("scope") === "all";
  return allProjects ? { kind: "allProjects" } : null;
}

/**
 * Remove a consumed legacy all-projects seed when the operator selects a
 * concrete project. Other route-owned filters remain intact.
 */
export function searchWithoutAllProjectsRouteSeed(
  pathname: string,
  search: string,
): string | null {
  const params = new URLSearchParams(search);
  const isSearchRoute = pathname === "/search" || pathname.startsWith("/search/");
  const key = isSearchRoute ? "projects" : "scope";
  if (params.get(key) !== "all") return null;
  params.delete(key);
  const nextSearch = params.toString();
  return nextSearch ? `?${nextSearch}` : "";
}

/** Ignore unrelated query/filter changes after a route intent is consumed. */
export function projectScopeRouteSeedToken(
  pathname: string,
  seed: ProjectScopeRouteSeed | null,
): string | null {
  if (!seed) return null;
  const segments = pathname.split("/").filter(Boolean);
  const ownerPath =
    segments[0] === "manage" || segments[0] === "admin"
      ? `/${segments.slice(0, 2).join("/")}`
      : `/${segments[0] ?? ""}`;
  return JSON.stringify([
    ownerPath,
    seed.kind,
    seed.kind === "project" ? seed.projectId : null,
  ]);
}

export function resolveProjectScope({
  featuresReady,
  enabled,
  projectsReady,
  projectIds,
  desiredScope,
  lastProjectId,
  defaultProjectId,
}: {
  featuresReady: boolean;
  enabled: boolean;
  projectsReady: boolean;
  projectIds: ReadonlySet<string>;
  desiredScope: ResolvedProjectScope;
  lastProjectId: string;
  defaultProjectId: string;
}): { scope: ProjectScope; lastProjectId: string } {
  if (!featuresReady || (enabled && !projectsReady)) {
    return { scope: { kind: "unresolved" }, lastProjectId };
  }

  if (!enabled) {
    return {
      scope: desiredScope,
      lastProjectId:
        desiredScope.kind === "project"
          ? desiredScope.projectId
          : lastProjectId,
    };
  }

  if (desiredScope.kind === "allProjects") {
    return {
      scope: desiredScope,
      lastProjectId: projectIds.has(lastProjectId)
        ? lastProjectId
        : defaultProjectId,
    };
  }

  const projectId = projectIds.has(desiredScope.projectId)
    ? desiredScope.projectId
    : defaultProjectId;
  return {
    scope: { kind: "project", projectId },
    lastProjectId: projectId,
  };
}

export type NewChatProjectScope = {
  enabled: boolean;
  allProjects: boolean;
  scopeProjectId: string | undefined;
  lastProjectId?: string;
};

/**
 * The concrete non-default project a new chat or browser call started from `/`
 * belongs to.
 *
 * When a concrete project is selected, it uses that project. Under All
 * projects, `/` still opens new chats and calls in `lastProjectId` (the
 * last-used project) so defaulting the sidebar to All projects does not change
 * where new chats land or what routing/pool the composer displays (T-1212).
 * Returns `undefined` when Projects is disabled or the target is the Default
 * Project (where no stamp is needed and routing resolves against Default
 * Project).
 */
export function resolveNewChatProjectId(
  scope: NewChatProjectScope | null | undefined,
  defaultProjectId: string,
): string | undefined {
  if (!scope || !scope.enabled) return undefined;
  const candidate = !scope.allProjects
    ? scope.scopeProjectId
    : scope.lastProjectId;
  if (!usableProjectId(candidate) || candidate === defaultProjectId) {
    return undefined;
  }
  return candidate;
}
