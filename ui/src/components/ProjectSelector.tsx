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
import {
  HEADER_ICON_BUTTON_PX,
  HEADER_POPOVER_MARKER,
  headerNubPopoverSideOffset,
} from "@/lib/header-popover";
import { cn } from "@/lib/utils";

const PROJECT_PAGE_SIZE = 20;
/** The phone trigger is `h-11`; the desktop one matches the 40px icon buttons. */
const PHONE_TRIGGER_PX = 44;
const NO_PROJECT_HIGHLIGHT = "__no_project_highlight__";
const PROJECT_HEADER_DARK_CLASS =
  "bg-[hsl(var(--brand-950)/0.9)] text-[hsl(var(--base-white))] shadow-sm ring-1 ring-[hsl(var(--base-white)/0.1)]";
const ALL_PROJECTS_HEADER_CLASS = ALL_PROJECTS_TRIGGER_CLASS;

interface ProjectSelectorProps {
  showDashboardButton?: boolean;
}

export function ProjectSelector({ showDashboardButton = true }: ProjectSelectorProps) {
  const navigate = useNavigate();
  const location = useLocation();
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
              className={query ? "pr-11" : undefined}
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
              "scrollbar-none min-w-0 w-full max-h-[calc(90dvh-5.5rem)] overflow-y-auto [&_[cmdk-list-sizer]]:w-full",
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
              className="min-h-11 min-w-0 w-full cursor-pointer gap-2 rounded-none border-b border-dashed border-border/40 px-3 py-0"
            >
              <Globe2
                className="h-4 w-4 shrink-0 text-destructive"
                aria-hidden="true"
              />
              <span className="min-w-0 flex-1 truncate">All projects</span>
            </CommandItem>
            {visibleProjects.map((project, index) => {
              const pinned = pinnedProjectIds.has(project.id);
              const previousPinned =
                index > 0 &&
                pinnedProjectIds.has(visibleProjects[index - 1].id);
              const separatesPinnedGroup =
                index > 0 && (pinned !== previousPinned);
              const nextProject = visibleProjects[index + 1];
              const showRowDivider =
                nextProject !== undefined &&
                pinned === pinnedProjectIds.has(nextProject.id);
              return (
                <Fragment key={project.id}>
                  {separatesPinnedGroup ? (
                    <div
                      data-testid="pinned-projects-separator"
                      className="h-2 w-full bg-muted/30"
                      aria-hidden="true"
                    />
                  ) : null}
                  <div
                    className={cn(
                      "relative min-h-11 w-full",
                      showRowDivider &&
                        "after:pointer-events-none after:absolute after:inset-x-3 after:bottom-0 after:border-b after:border-dashed after:border-border/40",
                    )}
                  >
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
                      className="group min-h-11 min-w-0 w-full cursor-pointer gap-2 rounded-none py-0 pl-3 pr-0"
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
                            "flex shrink-0 cursor-pointer items-center justify-center rounded-none text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                            "h-11 w-11 md:h-9 md:w-8",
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
                              "flex shrink-0 cursor-pointer items-center justify-center rounded-none hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-wait disabled:opacity-60",
                              "h-11 w-11 md:h-9 md:w-8",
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

      <div
        className="grid shrink-0 grid-cols-2 border-t border-border"
        onMouseEnter={() => setHighlightedProjectId("")}
      >
        <button
          type="button"
          className="flex min-h-11 min-w-0 cursor-pointer items-center justify-center gap-2 px-3 text-sm hover:bg-accent"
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
          className="flex min-h-11 min-w-0 cursor-pointer items-center justify-center gap-2 border-l border-border px-3 text-sm hover:bg-accent"
          onClick={() => {
            close();
            setCreateOpen(true);
          }}
        >
          <Plus className="h-4 w-4 text-muted-foreground" />
          Create Project
        </button>
      </div>
    </>
  );

  const trigger = (
    <div
      data-testid="project-selector-shell"
      className={cn(
        "flex h-full min-w-0 flex-1 animate-in items-center overflow-hidden fade-in-0 duration-200 motion-reduce:animate-none",
        showDashboardButton ? "gap-2" : "gap-0",
      )}
    >
      {showDashboardButton ? (
        <button
          type="button"
          data-testid="project-dashboard-button"
          className={cn(
            "flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-xl transition-opacity hover:opacity-80 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            headerAvatarUsesIconBox &&
              (allProjects
                ? ALL_PROJECTS_HEADER_CLASS
                : PROJECT_HEADER_DARK_CLASS),
          )}
          title="Dashboard"
          aria-label={`Open ${triggerName} dashboard`}
          onClick={() => {
            close();
            navigate(PROJECT_DASHBOARD_ROUTE);
          }}
        >
          {allProjects ? (
            <span
              aria-hidden="true"
              className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl"
            >
              <Globe2
                className="h-[18px] w-[18px] shrink-0"
                aria-hidden="true"
              />
            </span>
          ) : (
            <ProjectAvatar
              project={selectedProject!}
              size="header"
              tone="inherit"
            />
          )}
        </button>
      ) : null}
      <PopoverAnchor asChild>
        <span
          data-testid="project-selector-anchor"
          className="inline-flex w-fit min-w-0 max-w-full shrink md:w-auto md:flex-1"
        >
          <PopoverTrigger asChild>
            <button
              type="button"
              data-testid="project-selector-trigger"
              className={cn(
                "group inline-flex min-w-0 max-w-full cursor-pointer items-center gap-1 overflow-hidden rounded-xl pl-3 pr-2 transition-opacity hover:opacity-80 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring md:w-full",
                showDashboardButton ? "h-10" : "h-11",
                allProjects
                  ? ALL_PROJECTS_HEADER_CLASS
                  : PROJECT_HEADER_DARK_CLASS,
              )}
              title={triggerName.length > 40 ? triggerName : undefined}
              aria-label={
                allProjects
                  ? "Choose project. Current scope: All projects"
                  : `Choose project. Current project: ${triggerName}`
              }
              aria-expanded={open}
            >
              <span className="min-w-0 truncate text-left text-sm font-medium">
                {triggerName}
              </span>
              <ChevronDown className="h-4 w-4 shrink-0 transition-transform group-data-[state=open]:rotate-180" />
            </button>
          </PopoverTrigger>
        </span>
      </PopoverAnchor>
    </div>
  );

  return (
    <>
      <Popover
        open={open}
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
        {trigger}
        <PopoverContent
          side="bottom"
          align="start"
          // Flush with the bar's bottom edge, for the 40px desktop pill and
          // the 44px phone one alike (measured at the 52px bar). The marker
          // squares the top, where the panel meets the bar.
          sideOffset={headerNubPopoverSideOffset(
            showDashboardButton ? HEADER_ICON_BUTTON_PX : PHONE_TRIGGER_PX,
          )}
          {...HEADER_POPOVER_MARKER}
          arrow
          collisionPadding={8}
          onOpenAutoFocus={() => setContentReady(true)}
          className="flex max-h-[90dvh] w-[min(24rem,calc(100vw-1rem))] flex-col overflow-hidden p-0 shadow-lg"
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
