import { useState } from "react";
import { ChevronUp, Globe, Plus } from "lucide-react";

import { ProjectPickerPanel } from "@/components/ProjectPicker";
import { ProjectAvatar } from "@/components/projects/ProjectAvatar";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { RowActionSheet } from "@/components/RowActionsMenu";
import { ALL_PROJECTS_TRIGGER_CLASS } from "@/lib/all-projects-tone";
import { cn } from "@/lib/utils";
import { useProject } from "@/contexts/ProjectContext";

/**
 * The value the picker's first row carries. It is a sentinel, not a project
 * id: "All projects" is a scope, and ProjectContext owns it separately from
 * the selected project (private-repo/1p/plans/projects/sections/05-all-projects-mode.md).
 */
export const SIDEKICK_ALL_PROJECTS = "__all_projects__";

/** Why a new chat waits while the scope is every project: the footer's
 *  button says it on hover, and the header's mark says it when pressed. */
export const NEW_CHAT_NEEDS_PROJECT = "Choose a project first: a new chat belongs to one.";

/**
 * The panel's footer, 60 px: the site's project picker at the left with "All
 * projects" as its first row and its default, and a navy "New chat" at the
 * right (private-repo/1p/plans/sidekick/sections/24-side-panel.md).
 *
 * Choosing here moves the whole panel's scope, because the chat list, the
 * agents and a new chat all read the same ProjectContext the web app does.
 */
export function SidekickFooter({ onNewChat }: { onNewChat: () => void }) {
  // `scopeProjectId` rather than the raw selection: it is the resolved read of
  // the scope, undefined in All projects, which is exactly what marks the row.
  const { projects, allProjects, selectedProject, scopeProjectId, setSelectedProjectId, setAllProjects } =
    useProject();
  const [open, setOpen] = useState(false);
  const label = allProjects ? "All projects" : (selectedProject?.name ?? "All projects");
  return (
    <footer className="flex h-[60px] shrink-0 items-center gap-2 overflow-hidden border-t border-border bg-background px-3">
      {/* A bottom sheet, like every picker in the panel (RowActionSheet):
          the popover this was hung the site's 288 px panel off a 460 px
          column. The row that is already the scope is left out, as the
          agent picker leaves out the open agent: a list is for what you can
          move to (operator, 2026-09-13: "the currently selected project
          shouldnt be shown ... or maybe we make a mobile slideup for this
          too?"). The order is the site's own project tree, each level
          pinned first and then most recently used (ProjectPickerPanel,
          projectTreeRows). */}
      <button
        type="button"
        aria-label={`Project: ${label}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
        // The site's "All projects" red when the scope is every project
        // (lib/all-projects-tone.ts), as the header's selector wears it
        // (operator, 2026-09-13: "it should be red when it's all projects").
        className={cn(
          "flex h-9 min-w-0 max-w-[240px] items-center gap-2 rounded-lg pl-3 pr-2.5 text-[13px] font-medium transition-colors",
          allProjects
            ? ALL_PROJECTS_TRIGGER_CLASS
            : "border border-border bg-background text-foreground hover:bg-accent",
        )}
      >
        {allProjects || !selectedProject ? (
          <Globe className={cn("h-4 w-4 shrink-0", allProjects ? "text-white" : "text-brand-icon")} aria-hidden="true" />
        ) : (
          <ProjectAvatar project={selectedProject} size="md" />
        )}
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {/* Up, since the sheet it opens slides up from the bottom (operator,
            2026-09-13). */}
        <ChevronUp className={cn("h-3.5 w-3.5 shrink-0", allProjects ? "text-white/80" : "text-muted-foreground")} aria-hidden="true" />
      </button>
      <RowActionSheet
        action={open
          ? {
            key: "project",
            label: "Project",
            // No heading over the list (operator, 2026-09-13: "remove the
            // 'project' header too - pointless"); the title stays for a
            // screen reader.
            sheetTitleHidden: true,
            submenu: (close) => (
              <ProjectPickerPanel
                projects={projects}
                onChange={(projectId) => {
                  if (projectId === SIDEKICK_ALL_PROJECTS) setAllProjects(true);
                  else setSelectedProjectId(projectId);
                }}
                onRequestClose={close}
                excludeIds={!allProjects && scopeProjectId ? [scopeProjectId] : undefined}
                specialOption={allProjects ? undefined : { value: SIDEKICK_ALL_PROJECTS, label: "All projects" }}
              />
            ),
          }
          : null}
        onClose={() => setOpen(false)}
      />
      <div className="flex-1" />
      {/* A new chat belongs to one project, so under "All projects" the
          button waits, greyed, and says why on hover; the site hides it
          there outright (private-repo/1p/plans/projects/sections/05-all-projects-mode.md; operator,
          2026-09-13: "grayed out, with a popup notice"). The span carries the
          tooltip because a disabled button takes no pointer events. */}
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="inline-flex shrink-0">
            <button
              type="button"
              onClick={onNewChat}
              disabled={allProjects}
              className="flex h-9 shrink-0 items-center gap-1.5 rounded-full bg-primary pl-3 pr-4 text-[13px] font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:opacity-40"
            >
              <Plus className="h-[15px] w-[15px]" aria-hidden="true" />
              New chat
            </button>
          </span>
        </TooltipTrigger>
        {allProjects ? (
          <TooltipContent side="top" align="end" arrow>
            {NEW_CHAT_NEEDS_PROJECT}
          </TooltipContent>
        ) : null}
      </Tooltip>
    </footer>
  );
}
