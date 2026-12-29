import { useMemo } from "react";
import { Globe } from "lucide-react";
import { useProject } from "@/contexts/ProjectContext";
import { useRecentProjects } from "@/hooks/useRecentProjects";
import { filterProjectTreeRows, projectTreeRows } from "@/lib/project-tree";
import { resolveSidebarAllProjects, useSidebarProjectScope } from "@/lib/sidebar-project-scope";
import { projectLook } from "./app-rail-looks";
import type { AppRailOffer } from "./app-rail-offers";
import type { AppRailPickerRow } from "./app-rail-picker-rows";
import { appRailEntryKey, type AppRailEntryId } from "./app-rail-types";
import { AppRailPicker } from "./AppRailPicker";

const ALL: AppRailOffer = {
  kind: "builtin",
  ref: "all",
  name: "All projects",
  look: { kind: "picture", source: { kind: "icon", icon: Globe }, seed: "all", fallbackIcon: Globe, iconTone: "alert" },
};

export interface RailProjectListProps {
  /** All, or a project. `here` is the one the person is in: picking it still sets the chat list to it. */
  onSwitch: (to: AppRailEntryId & { here: boolean }) => void;
  onClose: () => void;
}

/**
 * Every project there is, for switching to one without pinning it. In the project selector's order: a project's own ones
 * under it, the pinned first and then the last used.
 */
export function RailProjectList({ onSwitch, onClose }: RailProjectListProps) {
  const { enabled, projects, pinnedProjectIds, allProjects, selectedProject } = useProject();
  const sidebarProjectScope = useSidebarProjectScope();
  const sidebarAllProjects = resolveSidebarAllProjects({
    projectsEnabled: enabled,
    contextAllProjects: allProjects,
    sidebarScopeMode: sidebarProjectScope,
  });
  const recent = useRecentProjects();
  const rows = useMemo(() => projectTreeRows(projects, pinnedProjectIds, recent), [pinnedProjectIds, projects, recent]);
  const chosen: AppRailEntryId | undefined = sidebarAllProjects ? ALL : selectedProject ? { kind: "project", ref: selectedProject.id } : undefined;

  const find = (wanted: string): AppRailPickerRow[] => {
    const all: AppRailPickerRow[] = ALL.name.toLocaleLowerCase().includes(wanted) ? [{ offer: ALL }] : [];
    const found = filterProjectTreeRows(rows, wanted).map(({ project, depth, context }): AppRailPickerRow => ({
      offer: { kind: "project", ref: project.id, name: project.name, look: projectLook(project) },
      depth,
      ...(context ? { context } : {}),
    }));
    // All stands last in a search, or "pro" and Enter would go there and not to the project meant.
    const [first, second] = wanted ? [found, all] : [all, found];
    return [...first, ...second.map((row, index) => (index === 0 && first.length > 0 ? { ...row, apart: true } : row))];
  };

  return (
    <AppRailPicker
      what="projects"
      find={find}
      chosen={chosen}
      onPick={(offer) => {
        onClose();
        onSwitch({ kind: offer.kind, ref: offer.ref, here: chosen !== undefined && appRailEntryKey(offer) === appRailEntryKey(chosen) });
      }}
    />
  );
}
