/* eslint-disable react-refresh/only-export-components */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useLocation, useNavigate } from "react-router-dom";

import { useFeatures, useGateway } from "@/gateway/hooks";
import { recordProjectUsage } from "@/hooks/useRecentProjects";
import { isNewChatPath } from "@/lib/chat-routes";
import {
  projectScopeRouteSeed,
  projectScopeRouteSeedToken,
  readPersistedProjectScope,
  resolveProjectScope,
  searchWithoutAllProjectsRouteSeed,
  writePersistedProjectScope,
  type ProjectScope,
  type ResolvedProjectScope,
} from "@/lib/project-scope";
import { useMonitor } from "@/monitors/hooks";
import { projectsMonitor } from "@/monitors/instances";
import {
  DEFAULT_PROJECT_ID,
  setProjectPinned as persistProjectPinned,
  type Project,
} from "@/monitors/projects";

export type { ProjectScope } from "@/lib/project-scope";

type ProjectSelectionState = {
  desiredScope: ResolvedProjectScope;
  lastProjectId: string;
  consumedRouteSeedKey: string | null;
  consumedBlankChatLocationKey: string | null;
};

export interface ProjectContextValue {
  enabled: boolean;
  scope: ProjectScope;
  ready: boolean;
  allProjects: boolean;
  scopeProjectId: string | undefined;
  requireProjectId: () => string | null;
  lastProjectId: string;
  selectedProjectId: string;
  setSelectedProjectId: (id: string) => void;
  setAllProjects: (allProjects: boolean) => void;
  selectedProject: Project | null;
  projects: Project[];
  pinnedProjectIds: Set<string>;
  canPinProjects: boolean;
  setProjectPinned: (projectId: string, pinned: boolean) => Promise<void>;
  loading: boolean;
}

const ProjectContext = createContext<ProjectContextValue | null>(null);

export function ProjectProvider({ children }: { children: ReactNode }) {
  const gateway = useGateway();
  const features = useFeatures();
  const location = useLocation();
  const navigate = useNavigate();
  const enabled = features?.methods.includes("project.list") === true;
  const canPinProjects = features?.methods.includes("project.pin.set") === true;
  const snapshot = useMonitor(projectsMonitor);
  const [projectsFreshForConnection, setProjectsFreshForConnection] =
    useState(false);
  const routeSeed = projectScopeRouteSeed(location.pathname, location.search);
  const routeSeedKey = projectScopeRouteSeedToken(location.pathname, routeSeed);
  const blankChatLocationKey = isNewChatPath(location.pathname)
    ? location.key
    : null;
  const [selectionState, setSelectionState] = useState<ProjectSelectionState>(() => {
    const persisted = readPersistedProjectScope(DEFAULT_PROJECT_ID);
    const lastProjectId =
      routeSeed?.kind === "project"
        ? routeSeed.projectId
        : persisted.lastProjectId;
    const seededScope = routeSeed ?? persisted.scope;
    return {
      desiredScope:
        blankChatLocationKey !== null && seededScope.kind === "allProjects"
          ? { kind: "project", projectId: lastProjectId }
          : seededScope,
      lastProjectId,
      consumedRouteSeedKey: routeSeedKey,
      consumedBlankChatLocationKey: blankChatLocationKey,
    };
  });

  let currentSelectionState = selectionState;
  if (routeSeed === null && currentSelectionState.consumedRouteSeedKey !== null) {
    currentSelectionState = {
      ...currentSelectionState,
      consumedRouteSeedKey: null,
    };
  } else if (
    routeSeed !== null &&
    routeSeedKey !== currentSelectionState.consumedRouteSeedKey
  ) {
    currentSelectionState = {
      ...currentSelectionState,
      desiredScope: routeSeed,
      lastProjectId:
        routeSeed.kind === "project"
          ? routeSeed.projectId
          : currentSelectionState.lastProjectId,
      consumedRouteSeedKey: routeSeedKey,
    };
  }

  if (
    blankChatLocationKey === null &&
    currentSelectionState.consumedBlankChatLocationKey !== null
  ) {
    currentSelectionState = {
      ...currentSelectionState,
      consumedBlankChatLocationKey: null,
    };
  } else if (
    blankChatLocationKey !== null &&
    blankChatLocationKey !== currentSelectionState.consumedBlankChatLocationKey
  ) {
    currentSelectionState = {
      ...currentSelectionState,
      desiredScope:
        currentSelectionState.desiredScope.kind === "allProjects"
          ? {
              kind: "project",
              projectId: currentSelectionState.lastProjectId,
            }
          : currentSelectionState.desiredScope,
      consumedBlankChatLocationKey: blankChatLocationKey,
    };
  }

  if (currentSelectionState !== selectionState) {
    setSelectionState(currentSelectionState);
  }

  const projectsSnapshotReady =
    projectsFreshForConnection && snapshot.data !== null;
  const projects = useMemo(
    () =>
      enabled && projectsSnapshotReady ? (snapshot.data?.projects ?? []) : [],
    [enabled, projectsSnapshotReady, snapshot.data?.projects],
  );
  const projectIds = useMemo(
    () => new Set(projects.map((project) => project.id)),
    [projects],
  );
  const pinnedProjectIds = useMemo(
    () =>
      new Set(
        enabled && projectsSnapshotReady
          ? (snapshot.data?.pinnedProjectIds ?? [])
          : [],
      ),
    [enabled, projectsSnapshotReady, snapshot.data?.pinnedProjectIds],
  );
  const resolution = resolveProjectScope({
    featuresReady: features !== null,
    enabled,
    projectsReady: projectsSnapshotReady,
    projectIds,
    desiredScope: currentSelectionState.desiredScope,
    lastProjectId: currentSelectionState.lastProjectId,
    defaultProjectId: DEFAULT_PROJECT_ID,
  });
  const { scope, lastProjectId } = resolution;
  const ready = scope.kind !== "unresolved";

  if (
    ready &&
    (lastProjectId !== currentSelectionState.lastProjectId ||
      scope.kind !== currentSelectionState.desiredScope.kind ||
      (scope.kind === "project" &&
        currentSelectionState.desiredScope.kind === "project" &&
        scope.projectId !== currentSelectionState.desiredScope.projectId))
  ) {
    currentSelectionState = {
      ...currentSelectionState,
      desiredScope: scope,
      lastProjectId,
    };
    setSelectionState(currentSelectionState);
  }

  useEffect(() => {
    const stopStatus = gateway.onStatus(() => {
      setProjectsFreshForConnection(false);
    });
    const stopChange = projectsMonitor.on("change", () => {
      if (gateway.status === "connected") {
        setProjectsFreshForConnection(true);
      }
    });
    return () => {
      stopStatus();
      stopChange();
    };
  }, [gateway]);

  useEffect(() => {
    if (!enabled) return;
    projectsMonitor.start(gateway);
    return () => projectsMonitor.stop();
  }, [enabled, gateway]);

  useEffect(() => {
    if (scope.kind === "unresolved") return;
    writePersistedProjectScope({ scope, lastProjectId });
  }, [lastProjectId, scope]);

  const clearRouteAllProjectsSeed = useCallback(() => {
    const nextSearch = searchWithoutAllProjectsRouteSeed(
      location.pathname,
      location.search,
    );
    if (nextSearch === null) return;
    navigate(
      {
        pathname: location.pathname,
        search: nextSearch,
        hash: location.hash,
      },
      { replace: true },
    );
  }, [location.hash, location.pathname, location.search, navigate]);

  const setSelectedProjectId = useCallback(
    (id: string) => {
      const projectId = id || DEFAULT_PROJECT_ID;
      const nextScope = { kind: "project", projectId } as const;
      setSelectionState((current) => ({
        ...current,
        desiredScope: nextScope,
        lastProjectId: projectId,
      }));
      clearRouteAllProjectsSeed();
      recordProjectUsage(projectId);
      writePersistedProjectScope({
        scope: nextScope,
        lastProjectId: projectId,
      });
    },
    [clearRouteAllProjectsSeed],
  );

  const setAllProjects = useCallback(
    (nextAllProjects: boolean) => {
      const nextScope: ResolvedProjectScope = nextAllProjects
        ? { kind: "allProjects" }
        : { kind: "project", projectId: lastProjectId };
      setSelectionState((current) => ({
        ...current,
        desiredScope: nextScope,
        lastProjectId,
      }));
      if (!nextAllProjects) clearRouteAllProjectsSeed();
      writePersistedProjectScope({ scope: nextScope, lastProjectId });
    },
    [clearRouteAllProjectsSeed, lastProjectId],
  );

  const setProjectPinned = useCallback(
    async (projectId: string, pinned: boolean) => {
      if (!canPinProjects) throw new Error("project_pinning_unavailable");
      const previous = pinnedProjectIds.has(projectId);
      projectsMonitor.setPinnedProject(projectId, pinned);
      try {
        await persistProjectPinned(gateway, projectId, pinned);
      } catch (error) {
        projectsMonitor.setPinnedProject(projectId, previous);
        throw error;
      }
    },
    [canPinProjects, gateway, pinnedProjectIds],
  );

  const allProjects = scope.kind === "allProjects";
  const scopeProjectId =
    enabled && scope.kind === "project" ? scope.projectId : undefined;
  const requireProjectId = useCallback(
    () => (enabled && scope.kind === "project" ? scope.projectId : null),
    [enabled, scope],
  );
  const selectedProject =
    scope.kind === "project"
      ? (projects.find((project) => project.id === scope.projectId) ?? null)
      : null;
  const selectedProjectWarningShownRef = useRef(false);
  if (!allProjects) selectedProjectWarningShownRef.current = false;

  const value = useMemo<ProjectContextValue>(() => {
    const contextWithoutLegacySelection: Omit<
      ProjectContextValue,
      "selectedProjectId"
    > = {
      enabled,
      scope,
      ready,
      allProjects,
      scopeProjectId,
      requireProjectId,
      lastProjectId,
      setSelectedProjectId,
      setAllProjects,
      selectedProject,
      projects,
      pinnedProjectIds,
      canPinProjects,
      setProjectPinned,
      loading:
        features === null ||
        (enabled && (!projectsSnapshotReady || snapshot.loading)),
    };
    return Object.defineProperty(
      contextWithoutLegacySelection,
      "selectedProjectId",
      {
        enumerable: true,
        get: () => {
          if (
            import.meta.env.DEV &&
            allProjects &&
            !selectedProjectWarningShownRef.current
          ) {
            selectedProjectWarningShownRef.current = true;
            console.warn(
              "[ProjectContext] selectedProjectId was read while All projects is active. Use scopeProjectId for reads or requireProjectId() for writes.",
            );
          }
          return lastProjectId;
        },
      },
    ) as ProjectContextValue;
  }, [
    allProjects,
    canPinProjects,
    enabled,
    features,
    lastProjectId,
    pinnedProjectIds,
    projects,
    projectsSnapshotReady,
    ready,
    requireProjectId,
    scope,
    scopeProjectId,
    selectedProject,
    setAllProjects,
    setProjectPinned,
    setSelectedProjectId,
    snapshot.loading,
  ]);

  return (
    <ProjectContext.Provider value={value}>{children}</ProjectContext.Provider>
  );
}

export function useProject(): ProjectContextValue {
  const value = useContext(ProjectContext);
  if (!value) throw new Error("useProject must be used within ProjectProvider");
  return value;
}
