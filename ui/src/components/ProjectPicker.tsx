import { useEffect, useMemo, useRef, useState, type ReactElement } from "react";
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

/** ProjectAvatar requires the avatar key; fall back to the default glyph. */
function withAvatar(project: ProjectPickerItem): Pick<Project, "id" | "name" | "avatar"> {
  return { ...project, avatar: project.avatar ?? { kind: "default" } };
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
  specialOption?: { value: string; label: string; hint?: string };
}) {
  const { pinnedProjectIds } = useProject();
  const recentProjectUsage = useRecentProjects();
  const [open, setOpen] = useState(false);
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
    if (!open) {
      setSearch("");
      setScrolled(false);
      return;
    }
    // Don't auto-focus search on mobile -- it opens the keyboard.
    if (isMobile) return;
    const timer = window.setTimeout(() => inputRef.current?.focus(), 50);
    return () => window.clearTimeout(timer);
  }, [open, isMobile]);

  const selected = projects.find((project) => project.id === value);

  const defaultTrigger = (
    <button
      type="button"
      disabled={disabled}
      aria-label={placeholder}
      className={cn(
        "group flex h-11 w-full min-w-0 items-center gap-2 rounded-md border border-border bg-card px-2.5 text-left text-xs transition-colors hover:bg-accent/50 disabled:cursor-not-allowed disabled:opacity-50 sm:h-8",
        triggerClassName,
      )}
    >
      {selected ? <ProjectAvatar project={withAvatar(selected)} size="md" /> : null}
      <span className={cn("min-w-0 flex-1 truncate", !selected && "text-muted-foreground")}>
        {selected ? selected.name : (value ?? placeholder)}
      </span>
      <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180" />
    </button>
  );

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{trigger ?? defaultTrigger}</PopoverTrigger>
      <PopoverContent align="start" side="bottom" arrow collisionPadding={8} className="w-72 p-0">
        <div
          className={cn(
            "relative z-10 rounded-t-xl bg-popover transition-shadow",
            scrolled && "shadow-[0_5px_8px_-4px_rgba(0,0,0,0.18)]",
          )}
        >
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <input
            ref={inputRef}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search projects..."
            aria-label="Search projects"
            className="w-full rounded-t-xl bg-transparent py-2.5 pl-9 pr-3 text-sm text-foreground outline-none placeholder:text-muted-foreground"
          />
        </div>
        <div
          className="max-h-72 overflow-y-auto rounded-b-xl"
          onScroll={(event) => setScrolled(event.currentTarget.scrollTop > 0)}
        >
          <div className="py-1">
            {specialOption ? (
              <button
                type="button"
                onClick={() => {
                  onChange(specialOption.value);
                  setOpen(false);
                }}
                className={cn(
                  "flex min-h-11 w-full items-center gap-2 px-2.5 py-1.5 text-left transition-colors",
                  value === specialOption.value ? "bg-[hsl(var(--brand-950))]" : "hover:bg-accent",
                )}
              >
                <Globe
                  className={cn(
                    "h-4 w-4 shrink-0",
                    value === specialOption.value ? "text-white" : "text-brand-icon",
                  )}
                  aria-hidden="true"
                />
                <div className="min-w-0 flex-1">
                  <div className={cn("truncate text-[13px] font-medium", value === specialOption.value ? "text-white" : "text-foreground")}>
                    {specialOption.label}
                  </div>
                  {specialOption.hint ? (
                    <div className={cn("truncate text-[11px]", value === specialOption.value ? "text-white/70" : "text-muted-foreground")}>
                      {specialOption.hint}
                    </div>
                  ) : null}
                </div>
              </button>
            ) : null}
            {filtered.map((project) => {
              const isSelected = project.id === value;
              return (
                <button
                  type="button"
                  key={project.id}
                  onClick={() => {
                    onChange(project.id);
                    setOpen(false);
                  }}
                  className={cn(
                    "flex min-h-11 w-full items-center gap-2 px-2.5 py-1.5 text-left transition-colors",
                    isSelected ? "bg-[hsl(var(--brand-950))]" : "hover:bg-accent",
                  )}
                >
                  <ProjectAvatar project={withAvatar(project)} size="md" />
                  <div className="min-w-0 flex-1">
                    <div className={cn("truncate text-[13px] font-medium", isSelected ? "text-white" : "text-foreground")}>
                      {project.name}
                    </div>
                    {project.description ? (
                      <div className={cn("truncate text-[11px]", isSelected ? "text-white/70" : "text-muted-foreground")}>
                        {project.description}
                      </div>
                    ) : null}
                  </div>
                </button>
              );
            })}
            {filtered.length === 0 && (
              <div className="px-3 py-4 text-center text-xs text-muted-foreground">
                {projects.length === 0 ? "No projects available" : "No projects found"}
              </div>
            )}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}
