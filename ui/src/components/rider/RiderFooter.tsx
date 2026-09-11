import { useState } from "react";
import { ChevronDown, Globe, Plus } from "lucide-react";

import { ProjectPickerPanel } from "@/components/ProjectPicker";
import { ProjectAvatar } from "@/components/projects/ProjectAvatar";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useProject } from "@/contexts/ProjectContext";

/**
 * The value the picker's first row carries. It is a sentinel, not a project
 * id: "All projects" is a scope, and ProjectContext owns it separately from
 * the selected project (planning/projects/all-projects-mode.md).
 */
export const RIDER_ALL_PROJECTS = "__all_projects__";

/**
 * The panel's footer, 60 px: the site's project picker at the left with "All
 * projects" as its first row and its default, and a navy "New chat" at the
 * right (planning/easy-rider/SIDEBAR.md).
 *
 * Choosing here moves the whole panel's scope, because the chat list, the
 * agents and a new chat all read the same ProjectContext the web app does.
 */
export function RiderFooter({ onNewChat }: { onNewChat: () => void }) {
  // `scopeProjectId` rather than the raw selection: it is the resolved read of
  // the scope, undefined in All projects, which is exactly what marks the row.
  const { projects, allProjects, selectedProject, scopeProjectId, setSelectedProjectId, setAllProjects } =
    useProject();
  const [open, setOpen] = useState(false);
  const label = allProjects ? "All projects" : (selectedProject?.name ?? "All projects");
  return (
    <footer className="flex h-[60px] shrink-0 items-center gap-2 overflow-hidden border-t border-border bg-background px-3">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label={`Project: ${label}`}
            className="flex h-9 min-w-0 max-w-[240px] items-center gap-2 rounded-lg border border-border bg-background pl-3 pr-2.5 text-[13px] font-medium text-foreground transition-colors hover:bg-accent"
          >
            {allProjects || !selectedProject ? (
              <Globe className="h-4 w-4 shrink-0 text-brand-icon" aria-hidden="true" />
            ) : (
              <ProjectAvatar project={selectedProject} size="md" />
            )}
            <span className="min-w-0 flex-1 truncate">{label}</span>
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          </button>
        </PopoverTrigger>
        <PopoverContent align="start" side="top" arrow collisionPadding={8} className="w-72 p-0">
          <ProjectPickerPanel
            projects={projects}
            value={allProjects ? RIDER_ALL_PROJECTS : scopeProjectId}
            onChange={(projectId) => {
              if (projectId === RIDER_ALL_PROJECTS) setAllProjects(true);
              else setSelectedProjectId(projectId);
            }}
            onRequestClose={() => setOpen(false)}
            specialOption={{ value: RIDER_ALL_PROJECTS, label: "All projects" }}
          />
        </PopoverContent>
      </Popover>
      <div className="flex-1" />
      <button
        type="button"
        onClick={onNewChat}
        className="flex h-9 shrink-0 items-center gap-1.5 rounded-full bg-primary pl-3 pr-4 text-[13px] font-medium text-primary-foreground transition-opacity hover:opacity-90"
      >
        <Plus className="h-[15px] w-[15px]" aria-hidden="true" />
        New chat
      </button>
    </footer>
  );
}
