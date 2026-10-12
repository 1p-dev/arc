import { Fragment, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { ChevronDown, Globe, Search } from "lucide-react";

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ProjectAvatar } from "@/components/projects/ProjectAvatar";
import { useProject } from "@/contexts/ProjectContext";
import { useIsMobile } from "@/hooks/use-mobile";
import { useRecentProjects } from "@/hooks/useRecentProjects";
import { orderProjectsByPinned } from "@/lib/project-ordering";
import { cn } from "@/lib/utils";
import type { Project } from "@/monitors/projects";

/** Anything the picker needs to render a project row. */
export type ProjectPickerItem = Pick<Project, "id" | "name"> &
  Partial<Pick<Project, "description" | "avatar">>;

export type ProjectPickerSpecialOption = {
  value: string;
  label: string;
  hint?: string;
};

export interface ProjectPickerPanelProps {
  projects: ProjectPickerItem[];
  value?: string;
  onChange: (projectId: string) => void;
  onRequestClose: () => void;
  excludeIds?: string[];
  specialOption?: ProjectPickerSpecialOption;
}

/**
 * A list row in the filter menu's size (planning/ui-shell B51, the demo's
 * `.menu-item`): 32px at 13px with 9px corners, inset in the list's 6px
 * padding, a 10px gap after the 20px avatar. On a phone it stays 44px for the
 * thumb.
 */
const ROW =
  "flex min-h-11 w-full items-center gap-2.5 rounded-[9px] px-2 py-1 text-left text-sm tracking-normal transition-colors md:min-h-8";

/** ProjectAvatar requires the avatar key; fall back to the default glyph. */
function withAvatar(project: ProjectPickerItem): Pick<Project, "id" | "name" | "avatar"> {
  return { ...project, avatar: project.avatar ?? { kind: "default" } };
}

/** Searchable project selector body for popovers and row-action submenus. */
export function ProjectPickerPanel({
  projects,
  value,
  onChange,
  onRequestClose,
  excludeIds,
  specialOption,
}: ProjectPickerPanelProps) {
  const { pinnedProjectIds } = useProject();
  const recentProjectUsage = useRecentProjects();
  const [search, setSearch] = useState("");
  const [scrolled, setScrolled] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const isMobile = useIsMobile();

  const ordered = useMemo(
    () => orderProjectsByPinned(projects, pinnedProjectIds, recentProjectUsage),
    [projects, pinnedProjectIds, recentProjectUsage],
  );
  const filtered = useMemo(() => {
    const excluded = new Set(excludeIds ?? []);
    const needle = search.trim().toLowerCase();
    return ordered.filter(
      (project) =>
        !excluded.has(project.id) &&
        (!needle ||
          project.name.toLowerCase().includes(needle) ||
          project.description?.toLowerCase().includes(needle)),
    );
  }, [ordered, search, excludeIds]);

  useEffect(() => {
    if (isMobile) return;
    const timer = window.setTimeout(() => inputRef.current?.focus(), 50);
    return () => window.clearTimeout(timer);
  }, [isMobile]);

  const choose = (projectId: string) => {
    onChange(projectId);
    onRequestClose();
  };

  return (
    <div className="w-72 max-w-[calc(100vw-1rem)] overflow-hidden rounded-[14px] bg-popover">
      <div
        className={cn(
          "relative z-10 bg-popover transition-shadow",
          scrolled && "shadow-[0_5px_8px_-4px_rgba(0,0,0,0.18)]",
        )}
      >
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
        <input
          ref={inputRef}
          type="search"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Escape" && event.key !== "Tab") {
              event.stopPropagation();
            }
          }}
          placeholder="Search projects..."
          aria-label="Search projects"
          className="w-full bg-transparent py-2.5 pl-9 pr-3 text-sm tracking-normal text-foreground outline-none placeholder:text-muted-foreground"
        />
      </div>
      <div
        className="max-h-72 overflow-y-auto"
        onScroll={(event) => setScrolled(event.currentTarget.scrollTop > 0)}
      >
        <div className="p-1.5">
          {specialOption ? (
            <button
              type="button"
              onClick={() => choose(specialOption.value)}
              className={cn(
                ROW,
                value === specialOption.value ? "bg-primary" : "hover:bg-accent",
              )}
            >
              {/* In the same 20 px box a project's avatar takes, so the
                  label lines up with the project names under it (operator,
                  2026-09-13: "'all projects' is badly aligned in the list"). */}
              <span className="flex h-5 w-5 shrink-0 items-center justify-center" aria-hidden="true">
                <Globe
                  className={cn(
                    "h-4 w-4",
                    value === specialOption.value ? "text-primary-foreground" : "text-brand-icon",
                  )}
                />
              </span>
              <div className="min-w-0 flex-1">
                <div className={cn("truncate", value === specialOption.value ? "text-primary-foreground" : "text-foreground")}>
                  {specialOption.label}
                </div>
                {specialOption.hint ? (
                  <div className={cn("truncate text-[11px]", value === specialOption.value ? "text-primary-foreground/70" : "text-muted-foreground")}>
                    {specialOption.hint}
                  </div>
                ) : null}
              </div>
            </button>
          ) : null}
          {filtered.map((project, index) => {
            const isSelected = project.id === value;
            // The pinned group is already first (orderProjectsByPinned); the
            // separator under it is the filter menu's hairline (B51), as in
            // the sidebar's project picker (operator, 2026-09-13: "put the
            // pinned projects first, as they have on the web's real project
            // picker - with a separator").
            const pinned = pinnedProjectIds.has(project.id);
            const separatesPinnedGroup =
              index > 0 && pinned !== pinnedProjectIds.has(filtered[index - 1].id);
            return (
              <Fragment key={project.id}>
              {separatesPinnedGroup ? (
                <div data-testid="pinned-projects-separator" className="mx-1.5 my-1 h-px bg-input" aria-hidden="true" />
              ) : null}
              <button
                type="button"
                onClick={() => choose(project.id)}
                className={cn(
                  ROW,
                  isSelected ? "bg-primary" : "hover:bg-accent",
                )}
              >
                <ProjectAvatar project={withAvatar(project)} size="md" />
                {/* The name alone: a description under some rows and not
                    others gave the list two row heights (operator,
                    2026-09-13: "remove the descriptions from the project
                    list.. it's causing layout madness"). It stays as the
                    row's tooltip. */}
                <div
                  className={cn("min-w-0 flex-1 truncate", isSelected ? "text-primary-foreground" : "text-foreground")}
                  title={project.description || undefined}
                >
                  {project.name}
                </div>
              </button>
              </Fragment>
            );
          })}
          {filtered.length === 0 && (
            <div className="px-3 py-4 text-center text-xs text-muted-foreground">
              {projects.length === 0 ? "No projects available" : "No projects found"}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * Form project picker: a compact trigger showing the chosen project, opening a
 * nub-anchored popover with a flush search box and avatar + name + description
 * rows. List ordering matches the global ProjectSelector (pinned first, then
 * most recently used). For switching the global project scope, use
 * `ProjectSelector` instead.
 *
 * Pass `trigger` to restyle the affordance (e.g. a `+ Add` chip in a
 * multi-select) and `excludeIds` to hide already-chosen projects.
 */
export function ProjectPicker({
  projects,
  value,
  onChange,
  placeholder = "Choose a project",
  disabled = false,
  triggerClassName,
  trigger,
  excludeIds,
  specialOption,
}: {
  projects: ProjectPickerItem[];
  value?: string;
  onChange: (projectId: string) => void;
  placeholder?: string;
  disabled?: boolean;
  triggerClassName?: string;
  /** Custom trigger element (rendered asChild) in place of the default box. */
  trigger?: ReactElement;
  /** Project ids to hide from the list. */
  excludeIds?: string[];
  /** Extra first row above the projects (e.g. an "all projects" scope). */
  specialOption?: ProjectPickerSpecialOption;
}) {
  const [open, setOpen] = useState(false);
  const selected = projects.find((project) => project.id === value);
  const selectedSpecial = specialOption?.value === value ? specialOption : undefined;
  const triggerLabel = selected?.name ?? selectedSpecial?.label ?? value ?? placeholder;

  const defaultTrigger = (
    <button
      type="button"
      disabled={disabled}
      aria-label={triggerLabel}
      className={cn(
        "group flex h-11 w-full min-w-0 items-center gap-2 rounded-md border border-border bg-card px-2.5 text-left text-xs transition-colors hover:bg-accent/50 disabled:cursor-not-allowed disabled:opacity-50 sm:h-8",
        triggerClassName,
      )}
    >
      {selected ? (
        <ProjectAvatar project={withAvatar(selected)} size="md" />
      ) : selectedSpecial ? (
        <Globe className="h-4 w-4 shrink-0 text-brand-icon" aria-hidden="true" />
      ) : null}
      <span className={cn("min-w-0 flex-1 truncate", !selected && !selectedSpecial && "text-muted-foreground")}>
        {triggerLabel}
      </span>
      <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180" />
    </button>
  );

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{trigger ?? defaultTrigger}</PopoverTrigger>
      <PopoverContent align="start" side="bottom" arrow collisionPadding={8} className="w-72 p-0">
        <ProjectPickerPanel
          projects={projects}
          value={value}
          onChange={onChange}
          onRequestClose={() => setOpen(false)}
          excludeIds={excludeIds}
          specialOption={specialOption}
        />
      </PopoverContent>
    </Popover>
  );
}
