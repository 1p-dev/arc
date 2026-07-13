/* eslint-disable react-refresh/only-export-components */
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { useFeatures, useGateway } from "@/gateway/hooks";
import { useMonitor } from "@/monitors/hooks";
import { projectsMonitor } from "@/monitors/instances";
import {
  DEFAULT_PROJECT_ID,
  setProjectPinned as persistProjectPinned,
  type Project,
} from "@/monitors/projects";
import { recordProjectUsage } from "@/hooks/useRecentProjects";

const STORAGE_KEY = "aa:selectedProjectId";

function initialProjectId(): string {
  try { return localStorage.getItem(STORAGE_KEY) || DEFAULT_PROJECT_ID; }
  catch { return DEFAULT_PROJECT_ID; }
}

interface ProjectContextValue {
  enabled: boolean;
  selectedProjectId: string;
  setSelectedProjectId: (id: string) => void;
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
  const enabled = features?.methods.includes("project.list") === true;
  const canPinProjects = features?.methods.includes("project.pin.set") === true;
  const snapshot = useMonitor(projectsMonitor);
  const [selectedProjectId, setSelectedProjectIdState] = useState(initialProjectId);
  const projects = useMemo(() => enabled ? snapshot.data?.projects ?? [] : [], [enabled, snapshot.data?.projects]);
  const pinnedProjectIds = useMemo(
    () => new Set(enabled ? snapshot.data?.pinnedProjectIds ?? [] : []),
    [enabled, snapshot.data?.pinnedProjectIds],
  );

  useEffect(() => {
    if (!enabled) return;
    projectsMonitor.start(gateway);
    return () => projectsMonitor.stop();
  }, [enabled, gateway]);

  const setSelectedProjectId = useCallback((id: string) => {
    setSelectedProjectIdState(id);
    recordProjectUsage(id);
    try { localStorage.setItem(STORAGE_KEY, id); } catch { /* storage unavailable */ }
  }, []);

  const setProjectPinned = useCallback(async (projectId: string, pinned: boolean) => {
    if (!canPinProjects) throw new Error("project_pinning_unavailable");
    const previous = pinnedProjectIds.has(projectId);
    projectsMonitor.setPinnedProject(projectId, pinned);
    try {
      await persistProjectPinned(gateway, projectId, pinned);
    } catch (error) {
      projectsMonitor.setPinnedProject(projectId, previous);
      throw error;
    }
  }, [canPinProjects, gateway, pinnedProjectIds]);

  useEffect(() => {
    if (!enabled || snapshot.data === null) return;
    if (!projects.some((project) => project.id === selectedProjectId)) {
      setSelectedProjectId(DEFAULT_PROJECT_ID);
    }
  }, [enabled, projects, selectedProjectId, setSelectedProjectId, snapshot.data]);

  const value = useMemo<ProjectContextValue>(() => ({
    enabled,
    selectedProjectId,
    setSelectedProjectId,
    selectedProject: projects.find((project) => project.id === selectedProjectId) ?? null,
    projects,
    pinnedProjectIds,
    canPinProjects,
    setProjectPinned,
    loading: enabled && snapshot.loading,
  }), [
    canPinProjects,
    enabled,
    pinnedProjectIds,
    projects,
    selectedProjectId,
    setProjectPinned,
    setSelectedProjectId,
    snapshot.loading,
  ]);

  return <ProjectContext.Provider value={value}>{children}</ProjectContext.Provider>;
}

export function useProject(): ProjectContextValue {
  const value = useContext(ProjectContext);
  if (!value) throw new Error("useProject must be used within ProjectProvider");
  return value;
}
