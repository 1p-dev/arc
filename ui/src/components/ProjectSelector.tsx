import { Fragment, useCallback, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  Globe2,
  Pencil,
  Pin,
  Plus,
  Settings,
  X,
} from "lucide-react";
import { useLocation, useNavigate } from "react-router-dom";
import { toast } from "sonner";

import { CreateProjectDialog } from "@/components/projects/CreateProjectDialog";
import { ProjectAvatar } from "@/components/projects/ProjectAvatar";
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { OverlayScrollbar } from "@/components/OverlayScrollbar";
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { useProject } from "@/contexts/ProjectContext";
import { useIsMobile } from "@/hooks/use-mobile";
import { useInfiniteSentinel } from "@/hooks/useInfiniteSentinel";
import { useRecentProjects } from "@/hooks/useRecentProjects";
import { orderProjectsByPinned } from "@/lib/project-ordering";
import { ALL_PROJECTS_SCOPE_SENTINEL } from "@/lib/project-scope";
import {
  PROJECT_DASHBOARD_ROUTE,
  PROJECT_ROUTE,
  shouldOpenProjectDashboardAfterSwitch,
} from "@/lib/project-routes";
import { ALL_PROJECTS_TRIGGER_CLASS } from "@/lib/all-projects-tone";
import { CORNER_POPOVER_SIDE_OFFSET, HEADER_POPOVER_MARKER } from "@/lib/header-popover";
import { cn } from "@/lib/utils";

const PROJECT_PAGE_SIZE = 20;
const NO_PROJECT_HIGHLIGHT = "__no_project_highlight__";
const PROJECT_HEADER_DARK_CLASS =
  "bg-primary text-primary-foreground shadow-sm ring-1 ring-[hsl(var(--base-white)/0.1)]";
const ALL_PROJECTS_HEADER_CLASS = ALL_PROJECTS_TRIGGER_CLASS;
/**
 * The picker's rows in the filter menu's size (planning/ui-shell B51, the
 * demo's `.menu-item`): 32px at 13px with 9px corners and a 10px gap, inset
 * in the list's 6px padding. On a phone they stay 44px for the thumb.
 */
const PICKER_ROW =
  "min-h-11 min-w-0 w-full cursor-pointer gap-2.5 rounded-[9px] py-0 text-sm tracking-normal md:min-h-8";
/** The filter menu's hairline (the mock's --hair), inset 12px from the panel's edges. */
const PICKER_HAIRLINE = "mx-1.5 my-1 h-px bg-input";
const FOOTER_ROW =
  "flex min-h-11 min-w-0 cursor-pointer items-center justify-center gap-2.5 rounded-[9px] px-2 text-sm tracking-normal hover:bg-accent md:min-h-8";

/**
 * The sidebar's project row (planning/ui-shell ruling 12, the mock's `.proj`),
 * in the desktop column and the phone drawer alike (B13): the avatar is the
 * Dashboard button, the name with a muted line under it when the project has
 * one and a chevron open the picker below the row, with the All projects
 * scope. The top bar's pill went with the bar (B1 as overturned).
 *
 * On a phone the row lives in the drawer, a modal Radix Sheet, and the picker
 * is portalled to body, outside the sheet's content. The sheet's scroll lock
 * (react-remove-scroll) cancels every wheel and touch move that starts outside
 * its content, so a non-modal picker there could not be scrolled by finger at
 * all. There the picker is modal: it takes its own lock, which sits on top of
 * the sheet's and lets its list scroll, and it traps focus and closes on an
 * outside press as the sheet's other menus do. The desktop column has no
 * dialog around it, so the picker stays non-modal there.
 */
export function ProjectSelector() {
  const navigate = useNavigate();
  const location = useLocation();
  const inDrawer = useIsMobile();
  const {
    enabled,
    projects,
    loading,
    ready,
    allProjects,
    lastProjectId,
    selectedProject,
    pinnedProjectIds,
    canPinProjects,
    setProjectPinned,
    setSelectedProjectId,
    setAllProjects,
  } = useProject();
  const [open, setOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [contentReady, setContentReady] = useState(false);
  const [query, setQuery] = useState("");
  const [visibleCount, setVisibleCount] = useState(PROJECT_PAGE_SIZE);
  const [highlightedProjectId, setHighlightedProjectId] = useState("");
  const [listScrolled, setListScrolled] = useState(false);
  const [pendingPinIds, setPendingPinIds] = useState<Set<string>>(() => new Set());
  const recentProjectUsage = useRecentProjects();
  const searchInputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);

  const filteredProjects = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    const filtered = [];
    for (const project of orderProjectsByPinned(
      projects,
      pinnedProjectIds,
      recentProjectUsage,
    )) {
      if (!allProjects && project.id === lastProjectId) continue;
      const matchesQuery =
        !needle ||
        project.name.toLocaleLowerCase().includes(needle) ||
        project.description?.toLocaleLowerCase().includes(needle);
      if (matchesQuery) filtered.push(project);
    }
    return filtered;
  }, [
    pinnedProjectIds,
    projects,
    query,
    recentProjectUsage,
    allProjects,
    lastProjectId,
  ]);
  const visibleProjects = filteredProjects.slice(0, visibleCount);
  const canLoadMore = visibleCount < filteredProjects.length;
  const showSearch = projects.length > PROJECT_PAGE_SIZE;
  const loadMore = useCallback(() => {
    setVisibleCount((current) =>
      Math.min(current + PROJECT_PAGE_SIZE, filteredProjects.length),
    );
  }, [filteredProjects.length]);
  useInfiniteSentinel(
    sentinelRef,
    listRef,
    loadMore,
    open && contentReady && canLoadMore,
  );

  if (
    !enabled ||
    loading ||
    !ready ||
    (!allProjects && !selectedProject)
  ) {
    return null;
  }

  const triggerName = allProjects ? "All projects" : selectedProject!.name;
  const headerAvatarUsesIconBox =
    allProjects ||
    (selectedProject!.avatar?.kind !== "image" &&
      selectedProject!.avatar?.kind !== "initials");
  // The row's muted line: the project's description, when it has one. All
  // projects has none.
  const panelSubLine = allProjects ? null : selectedProject!.description?.trim() || null;

  const close = () => {
    setOpen(false);
    setQuery("");
    setVisibleCount(PROJECT_PAGE_SIZE);
    setHighlightedProjectId("");
    setListScrolled(false);
  };

  const togglePinned = (projectId: string) => {
    if (pendingPinIds.has(projectId)) return;
    const pinned = pinnedProjectIds.has(projectId);
    setPendingPinIds((current) => new Set(current).add(projectId));
    void setProjectPinned(projectId, !pinned)
      .catch((error) => {
        toast.error("Could not update project pin", {
          description: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        setPendingPinIds((current) => {
          const next = new Set(current);
          next.delete(projectId);
          return next;
        });
      });
    setVisibleCount(PROJECT_PAGE_SIZE);
  };

  const projectPicker = (
    <>
      <Command
        shouldFilter={false}
        value={highlightedProjectId || NO_PROJECT_HIGHLIGHT}
        onValueChange={setHighlightedProjectId}
        className="h-auto min-h-0 flex-1 rounded-none"
      >
        {showSearch ? (
          <div
            data-testid="project-search-header"
            className={cn(
              "relative z-10 w-full bg-popover transition-shadow duration-200",
              listScrolled &&
                "shadow-[0_4px_6px_-5px_rgba(0,0,0,0.16)]",
            )}
            onMouseEnter={() => setHighlightedProjectId("")}
          >
            <CommandInput
              ref={searchInputRef}
              value={query}
              onFocus={() => setHighlightedProjectId("")}
              onValueChange={(value) => {
                setQuery(value);
                setVisibleCount(PROJECT_PAGE_SIZE);
                setListScrolled(false);
              }}
              className={cn("text-sm tracking-normal", query && "pr-11")}
              placeholder="Search projects..."
            />
            {query ? (
              <button
                type="button"
                aria-label="Clear project search"
                className="absolute right-0 top-0 flex h-11 w-11 cursor-pointer items-center justify-center"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  setQuery("");
                  setVisibleCount(PROJECT_PAGE_SIZE);
                  setListScrolled(false);
                  searchInputRef.current?.focus();
                }}
              >
                <span className="flex h-6 w-6 items-center justify-center rounded-full bg-muted text-muted-foreground transition-colors hover:bg-accent hover:text-foreground">
                  <X className="h-3.5 w-3.5" />
                </span>
              </button>
            ) : null}
          </div>
        ) : null}
        <div className="relative flex min-h-0 w-full flex-1 overflow-hidden">
          <CommandList
            ref={listRef}
            className={cn(
              "scrollbar-none min-w-0 w-full max-h-[calc(90dvh-5.5rem)] overflow-y-auto p-1.5 [&_[cmdk-list-sizer]]:w-full",
            )}
            onScroll={(event) => {
              const list = event.currentTarget;
              setListScrolled(list.scrollTop > 0);
              if (
                canLoadMore &&
                list.scrollHeight - list.scrollTop - list.clientHeight <= 200
              )
                loadMore();
            }}
          >
            <CommandEmpty>No projects found.</CommandEmpty>
            <CommandItem
              value={ALL_PROJECTS_SCOPE_SENTINEL}
              onPointerLeave={() => setHighlightedProjectId("")}
              onSelect={() => {
                setAllProjects(true);
                close();
                if (
                  shouldOpenProjectDashboardAfterSwitch(location.pathname, {
                    preserveChatRoutes: true,
                  })
                ) {
                  navigate(PROJECT_DASHBOARD_ROUTE);
                }
              }}
              className={cn(PICKER_ROW, "px-2")}
            >
              <Globe2
                className="h-4 w-4 shrink-0 text-destructive"
                aria-hidden="true"
              />
              <span className="min-w-0 flex-1 truncate">All projects</span>
            </CommandItem>
            {/* The scope apart from the projects: a hairline, where the rows
                under it no longer carry dividers of their own. */}
            {visibleProjects.length > 0 ? (
              <div
                data-testid="all-projects-separator"
                className={PICKER_HAIRLINE}
                aria-hidden="true"
              />
            ) : null}
            {visibleProjects.map((project, index) => {
              const pinned = pinnedProjectIds.has(project.id);
              const previousPinned =
                index > 0 &&
                pinnedProjectIds.has(visibleProjects[index - 1].id);
              const separatesPinnedGroup =
                index > 0 && (pinned !== previousPinned);
              return (
                <Fragment key={project.id}>
                  {separatesPinnedGroup ? (
                    <div
                      data-testid="pinned-projects-separator"
                      className={PICKER_HAIRLINE}
                      aria-hidden="true"
                    />
                  ) : null}
                  {/* No divider under each row: the filter menu's rows stand
                      apart by their hover tone alone (B51). */}
                  <div className="relative w-full">
                    <CommandItem
                      value={project.id}
                      onPointerLeave={() => setHighlightedProjectId("")}
                      onSelect={() => {
                        setSelectedProjectId(project.id);
                        close();
                        if (
                          shouldOpenProjectDashboardAfterSwitch(location.pathname)
                        ) {
                          navigate(PROJECT_DASHBOARD_ROUTE);
                        }
                      }}
                      title={project.name.length > 40 ? project.name : undefined}
                      className={cn(PICKER_ROW, "group pl-2 pr-0")}
                    >
                      <ProjectAvatar project={project} size="sm" />
                      <span className="min-w-0 flex-1 truncate">
                        {project.name}
                      </span>
                      <div
                        data-project-row-controls
                        className={cn(
                          "flex shrink-0 items-center",
                          "opacity-100 md:opacity-0 md:transition-opacity md:group-hover:opacity-100 md:group-focus-within:opacity-100",
                        )}
                      >
                        <button
                          type="button"
                          className={cn(
                            "flex shrink-0 cursor-pointer items-center justify-center rounded-[9px] text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                            "h-11 w-11 md:h-8 md:w-8",
                          )}
                          aria-label={`Edit ${project.name}`}
                          title="Manage project"
                          onClick={(event) => {
                            event.stopPropagation();
                            setSelectedProjectId(project.id);
                            close();
                            navigate(PROJECT_ROUTE);
                          }}
                        >
                          <Pencil className="h-4 w-4" />
                        </button>
                        {canPinProjects ? (
                          <button
                            type="button"
                            disabled={pendingPinIds.has(project.id)}
                            className={cn(
                              "flex shrink-0 cursor-pointer items-center justify-center rounded-[9px] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-wait disabled:opacity-60",
                              "h-11 w-11 md:h-8 md:w-8",
                              pinned ? "text-primary" : "text-muted-foreground",
                            )}
                            aria-label={`${pinned ? "Unpin" : "Pin"} ${project.name}`}
                            title={`${pinned ? "Unpin" : "Pin"} project`}
                            onClick={(event) => {
                              event.stopPropagation();
                              togglePinned(project.id);
                            }}
                          >
                            <Pin
                              className={cn(
                                "h-4 w-4",
                                pinned ? "fill-current" : null,
                              )}
                            />
                          </button>
                        ) : null}
                      </div>
                    </CommandItem>
                  </div>
                </Fragment>
              );
            })}
            {canLoadMore ? (
              <div
                ref={sentinelRef}
                className="h-px w-full"
                aria-hidden="true"
              />
            ) : null}
          </CommandList>
          <OverlayScrollbar scrollRef={listRef} alwaysVisible />
        </div>
      </Command>

      {/* The footer under the filter menu's hairline: two plain rows side by
          side at the rows' own size. */}
      <div
        className="shrink-0 px-1.5 pb-1.5"
        onMouseEnter={() => setHighlightedProjectId("")}
      >
        <div className={cn(PICKER_HAIRLINE, "mt-0")} aria-hidden="true" />
        <div className="grid grid-cols-2 gap-1">
        <button
          type="button"
          className={FOOTER_ROW}
          onClick={() => {
            close();
            navigate(PROJECT_ROUTE);
          }}
        >
          <Settings className="h-4 w-4 text-muted-foreground" />
          Manage Project
        </button>
        <button
          type="button"
          className={FOOTER_ROW}
          onClick={() => {
            close();
            setCreateOpen(true);
          }}
        >
          <Plus className="h-4 w-4 text-muted-foreground" />
          Create Project
        </button>
        </div>
      </div>
    </>
  );

  // The sidebar's row: the mock's .proj, 26px round avatar,
  // 9px gaps, 7px by 8px padding, 10px corners, the hover tone. The avatar is
  // the Dashboard button, the name and its line are the picker's trigger, and
  // the popover anchors to the whole row so it opens below it.
  const panelTrigger = (
    <PopoverAnchor asChild>
      <div
        data-testid="project-selector-shell"
        data-project-selector-variant="panel"
        className="mx-2 mb-1.5 mt-0.5 flex min-w-0 items-center gap-[9px] rounded-[10px] px-2 py-[7px] transition-colors hover:bg-sidebar-accent"
      >
        <button
          type="button"
          data-testid="project-dashboard-button"
          data-sidebar-touch-target
          className="flex h-[26px] w-[26px] shrink-0 cursor-pointer items-center justify-center focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          title="Dashboard"
          aria-label={`Open ${triggerName} dashboard`}
          onClick={() => {
            close();
            navigate(PROJECT_DASHBOARD_ROUTE);
          }}
        >
          <span
            aria-hidden="true"
            data-project-panel-avatar
            className={cn(
              "flex h-[26px] w-[26px] shrink-0 items-center justify-center overflow-hidden rounded-full [corner-shape:round]",
              headerAvatarUsesIconBox &&
                (allProjects
                  ? ALL_PROJECTS_HEADER_CLASS
                  : PROJECT_HEADER_DARK_CLASS),
            )}
          >
            {allProjects ? (
              <Globe2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            ) : (
              <ProjectAvatar
                project={selectedProject!}
                size="panel"
                tone="inherit"
              />
            )}
          </span>
        </button>
        <span data-testid="project-selector-anchor" className="flex min-w-0 flex-1">
          <PopoverTrigger asChild>
            <button
              type="button"
              data-testid="project-selector-trigger"
              data-sidebar-touch-target
              className="group flex min-w-0 flex-1 cursor-pointer items-center gap-[9px] rounded-[8px] text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              title={triggerName.length > 40 ? triggerName : undefined}
              aria-label={
                allProjects
                  ? "Choose project. Current scope: All projects"
                  : `Choose project. Current project: ${triggerName}`
              }
              aria-expanded={open}
            >
              <span className="min-w-0 flex-1 leading-[1.2]">
                <span
                  className={cn(
                    "block truncate text-sm font-medium",
                    allProjects ? "text-destructive" : "text-sidebar-foreground",
                  )}
                >
                  {triggerName}
                </span>
                {panelSubLine ? (
                  <span className="block truncate text-[11px] font-normal text-muted-foreground">
                    {panelSubLine}
                  </span>
                ) : null}
              </span>
              <ChevronDown
                className="h-4 w-4 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180"
                strokeWidth={1.75}
                aria-hidden="true"
              />
            </button>
          </PopoverTrigger>
        </span>
      </div>
    </PopoverAnchor>
  );

  return (
    <>
      <Popover
        open={open}
        modal={inDrawer}
        onOpenChange={(nextOpen) => {
          setOpen(nextOpen);
          if (!nextOpen) {
            setContentReady(false);
            setQuery("");
            setVisibleCount(PROJECT_PAGE_SIZE);
            setHighlightedProjectId("");
            setListScrolled(false);
          }
        }}
      >
        {panelTrigger}
        <PopoverContent
          side="bottom"
          align="start"
          // A plain 8px drop below the row with no nub; the corner marker
          // keeps the rounding while the opaque backing stays (index.css,
          // data-shell-corner).
          sideOffset={CORNER_POPOVER_SIDE_OFFSET}
          {...HEADER_POPOVER_MARKER}
          data-shell-corner=""
          collisionPadding={8}
          onOpenAutoFocus={() => setContentReady(true)}
          className="flex max-h-[min(90dvh,calc(var(--radix-popover-content-available-height,90dvh)-8px))] w-[min(24rem,calc(100vw-1rem))] flex-col overflow-hidden rounded-[14px] border-0 p-0 shadow-floating"
        >
          {projectPicker}
        </PopoverContent>
      </Popover>
      <CreateProjectDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
      />
    </>
  );
}
