import { Fragment, useEffect, useId, useMemo, useRef, useState, type ReactElement, type ReactNode } from "react";
import { ChevronDown, Globe, Search, type LucideIcon } from "lucide-react";

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ProjectAvatar } from "@/components/projects/ProjectAvatar";
import { projectTreeIndentClass } from "@/components/projects/project-tree-indent";
import { DRAWER_ROW } from "@/components/sidebar/drawer-rows";
import { useProject } from "@/contexts/ProjectContext";
import { useIsMobile } from "@/hooks/use-mobile";
import { useRecentProjects } from "@/hooks/useRecentProjects";
import {
  filterProjectTreeRows,
  projectRowDescription,
  projectTreeRows,
  separatesPinnedGroup,
} from "@/lib/project-tree";
import { cn } from "@/lib/utils";
import type { Project } from "@/monitors/projects";

/** Anything the picker needs to render a project row; with `parentId`, children sit under their parent. */
export type ProjectPickerItem = Pick<Project, "id" | "name"> &
  Partial<Pick<Project, "description" | "avatar" | "parentId">>;

export type ProjectPickerSpecialOption = {
  value: string;
  label: string;
  hint?: string;
  /** The row's glyph; the globe of an "All projects" scope when absent. */
  icon?: LucideIcon;
};

export interface ProjectPickerPanelProps {
  projects: ProjectPickerItem[];
  value?: string;
  onChange: (projectId: string) => void;
  onRequestClose: () => void;
  excludeIds?: string[];
  specialOption?: ProjectPickerSpecialOption;
  /**
   * `popover` (the default) is the 18rem body of a popup; `sheet` fills a phone
   * bottom sheet without a nested rounded box; `page` is the same list as a
   * card on a page, its width the page's measure and its height the rows', so
   * the page owns the scrolling (the New chat project chooser).
   */
  layout?: "popover" | "page" | "sheet";
  /** A row pinned under the list, over a hairline, such as New project. */
  footer?: ReactNode;
  /** A row's height on a phone: a finger's 44px, or the drawer's where the chat list opens it (drawer-rows.ts). */
  phoneRows?: ProjectPickerPhoneRows;
}

export type ProjectPickerPhoneRows = "finger" | "drawer";

/**
 * A list row in the filter menu's size (private-repo/1p/plans/ui-shell/ B51, the demo's
 * `.menu-item`): 32px at 13px with 9px corners, inset in the list's 6px
 * padding, a 10px gap after the 20px avatar. On a phone it is 44px for the
 * thumb, unless `phoneRows` asks for the drawer's height.
 */
const ROW =
  "relative flex min-h-11 w-full items-center gap-2.5 rounded-[9px] px-2 py-1 text-left text-sm tracking-normal transition-colors md:min-h-8";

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
  layout = "popover",
  footer,
  phoneRows = "finger",
}: ProjectPickerPanelProps) {
  const { pinnedProjectIds } = useProject();
  const recentProjectUsage = useRecentProjects();
  const [search, setSearch] = useState("");
  const [scrolled, setScrolled] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const isMobile = useIsMobile();
  const descriptionId = useId();

  // The project tree: children under their parent, each level pinned first
  // and then by recent use. A search match keeps its ancestors, and an
  // excluded project (the chat's own) leaves its parents and children in place.
  const rows = useMemo(
    () => projectTreeRows(projects, pinnedProjectIds, recentProjectUsage),
    [projects, pinnedProjectIds, recentProjectUsage],
  );
  const filtered = useMemo(
    () => filterProjectTreeRows(rows, search, excludeIds),
    [rows, search, excludeIds],
  );
  const SpecialIcon = specialOption?.icon ?? Globe;
  const page = layout === "page";
  const sheet = layout === "sheet";
  const row = cn(ROW, phoneRows === "drawer" && DRAWER_ROW);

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
    <div
      className={cn(
        page
          ? "w-full overflow-hidden rounded-xl bg-card shadow-surface"
          : sheet
            ? "flex min-h-0 flex-1 flex-col bg-popover"
            : "w-72 max-w-[calc(100vw-1rem)] overflow-hidden rounded-[14px] bg-popover",
      )}
    >
      <div
        className={cn(
          "relative z-10 shrink-0 transition-shadow",
          page ? "border-b border-border bg-card" : "bg-popover",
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
          className={cn(
            "w-full bg-transparent pl-9 pr-3 text-sm tracking-normal text-foreground outline-none placeholder:text-muted-foreground",
            // A page's field is a finger's height on a phone.
            page ? "py-3 md:py-2.5" : "py-2.5",
          )}
        />
      </div>
      <div
        className={
          page
            ? undefined
            : sheet
              ? "min-h-0 flex-1 overflow-y-auto overscroll-contain"
              : "max-h-[min(18rem,calc(var(--radix-popover-content-available-height,100dvh)-3.5rem))] overflow-y-auto overscroll-contain"
        }
        onScroll={page ? undefined : (event) => setScrolled(event.currentTarget.scrollTop > 0)}
      >
        <div className="p-1.5">
          {specialOption ? (
            <button
              type="button"
              onClick={() => choose(specialOption.value)}
              className={cn(
                row,
                value === specialOption.value ? "bg-primary" : "hover:bg-accent",
              )}
            >
              {/* In the same 20 px box a project's avatar takes, so the
                  label lines up with the project names under it (operator,
                  2026-09-13: "'all projects' is badly aligned in the list"). */}
              <span className="flex h-5 w-5 shrink-0 items-center justify-center" aria-hidden="true">
                <SpecialIcon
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
          {filtered.map(({ project, depth, excluded }, index) => {
            // The chosen row is filled; an excluded one never is.
            const isSelected = project.id === value && !excluded;
            const description = projectRowDescription(projects, project.id, { current: excluded });
            // The pinned groups are already first (projectTreeRows); the
            // separator under them is the filter menu's hairline (B51), as in
            // the sidebar's project picker (operator, 2026-09-13: "put the
            // pinned projects first, as they have on the web's real project
            // picker - with a separator"). A group is pinned by its top-level
            // project (separatesPinnedGroup).
            return (
              <Fragment key={project.id}>
              {separatesPinnedGroup(filtered, index, pinnedProjectIds) ? (
                <div data-testid="pinned-projects-separator" className="mx-1.5 my-1 h-px bg-input" aria-hidden="true" />
              ) : null}
              {/* An excluded project (the chat's own) shows only where its
                  children follow, to keep them under it; it cannot be chosen. */}
              <button
                type="button"
                onClick={() => choose(project.id)}
                disabled={excluded}
                data-project-tree-depth={depth}
                aria-describedby={description ? `${descriptionId}-${project.id}` : undefined}
                aria-current={isSelected ? "true" : undefined}
                className={cn(
                  row,
                  projectTreeIndentClass(depth, "picker"),
                  excluded
                    ? "cursor-default text-muted-foreground"
                    : isSelected ? "bg-primary text-primary-foreground" : "hover:bg-accent",
                )}
              >
                {/* On the chosen row a glyph takes the row's foreground, as
                    the sidebar's current row does: the brand tone is the
                    primary, the row's own fill. An excluded row's glyph is
                    greyed with its name, by colour: opacity would cost the
                    text its sharpness on Windows. */}
                <ProjectAvatar project={withAvatar(project)} size="md" tone={isSelected || excluded ? "inherit" : "brand"} />
                {/* The name alone: a description under some rows and not
                    others gave the list two row heights (operator,
                    2026-09-13: "remove the descriptions from the project
                    list.. it's causing layout madness"). It stays as the
                    row's tooltip. */}
                <div
                  className={cn("min-w-0 flex-1 truncate", isSelected ? "text-primary-foreground" : excluded ? "text-muted-foreground" : "text-foreground")}
                  title={project.description || undefined}
                >
                  {project.name}
                </div>
              </button>
              {description ? (
                <span id={`${descriptionId}-${project.id}`} hidden>
                  {description}
                </span>
              ) : null}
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
      {footer ? <div className="border-t border-border p-1.5">{footer}</div> : null}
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
  id,
  ariaLabel,
  phoneRows,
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
  /** The default trigger's id, for a form label. */
  id?: string;
  /** The default trigger's accessible name, when the chosen name alone would not say what it is for. */
  ariaLabel?: string;
  phoneRows?: ProjectPickerPhoneRows;
}) {
  const [open, setOpen] = useState(false);
  const selected = projects.find((project) => project.id === value);
  const selectedSpecial = specialOption?.value === value ? specialOption : undefined;
  const triggerLabel = selected?.name ?? selectedSpecial?.label ?? value ?? placeholder;
  const SelectedSpecialIcon = selectedSpecial?.icon ?? Globe;

  const defaultTrigger = (
    <button
      id={id}
      type="button"
      disabled={disabled}
      aria-label={ariaLabel ?? triggerLabel}
      className={cn(
        "group flex h-11 w-full min-w-0 items-center gap-2 rounded-md border border-border bg-card px-2.5 text-left text-xs transition-colors hover:bg-accent/50 disabled:cursor-not-allowed disabled:opacity-50 sm:h-8",
        triggerClassName,
      )}
    >
      {selected ? (
        <ProjectAvatar project={withAvatar(selected)} size="md" />
      ) : selectedSpecial ? (
        <SelectedSpecialIcon className="h-4 w-4 shrink-0 text-brand-icon" aria-hidden="true" />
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
          phoneRows={phoneRows}
        />
      </PopoverContent>
    </Popover>
  );
}
