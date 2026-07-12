import { useCallback, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  FolderKanban,
  Pin,
  Plus,
  Settings,
  X,
} from "lucide-react";
import { useNavigate } from "react-router-dom";

import { CreateProjectDialog } from "@/components/projects/CreateProjectDialog";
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
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { useProject } from "@/contexts/ProjectContext";
import { useInfiniteSentinel } from "@/hooks/useInfiniteSentinel";
import {
  orderProjectsByPinned,
  usePinnedProjects,
} from "@/hooks/usePinnedProjects";
import { useRecentProjects } from "@/hooks/useRecentProjects";
import { PROJECT_EDIT_ROUTE } from "@/lib/project-routes";
import { DEFAULT_PROJECT_NAME } from "@/monitors/projects";
import { cn } from "@/lib/utils";

const PROJECT_PAGE_SIZE = 20;

export function ProjectSelector({
  collapsed = false,
  mobile = false,
}: {
  collapsed?: boolean;
  mobile?: boolean;
}) {
  const navigate = useNavigate();
  const {
    enabled,
    projects,
    selectedProject,
    selectedProjectId,
    setSelectedProjectId,
  } = useProject();
  const [open, setOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [contentReady, setContentReady] = useState(false);
  const [query, setQuery] = useState("");
  const [visibleCount, setVisibleCount] = useState(PROJECT_PAGE_SIZE);
  const [highlightedProjectId, setHighlightedProjectId] = useState("");
  const { pinnedProjectIds, togglePinnedProject } = usePinnedProjects();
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
      const matchesQuery =
        !needle ||
        project.name.toLocaleLowerCase().includes(needle) ||
        project.description?.toLocaleLowerCase().includes(needle);
      if (matchesQuery) filtered.push(project);
    }
    return filtered;
  }, [pinnedProjectIds, projects, query, recentProjectUsage]);
  const visibleProjects = filteredProjects.slice(0, visibleCount);
  const canLoadMore = visibleCount < filteredProjects.length;
  const showSearch = mobile || projects.length > PROJECT_PAGE_SIZE;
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

  if (!enabled) return null;

  const close = () => {
    setOpen(false);
    setQuery("");
    setVisibleCount(PROJECT_PAGE_SIZE);
    setHighlightedProjectId("");
  };

  const togglePinned = (projectId: string) => {
    togglePinnedProject(projectId);
    setVisibleCount(PROJECT_PAGE_SIZE);
  };

  const projectPicker = (
    <>
      <Command
        shouldFilter={false}
        value={highlightedProjectId}
        onValueChange={setHighlightedProjectId}
        className="h-auto min-h-0 flex-1 rounded-none"
      >
        {showSearch ? (
          <div className="relative">
            <CommandInput
              ref={searchInputRef}
              value={query}
              onValueChange={(value) => {
                setQuery(value);
                setVisibleCount(PROJECT_PAGE_SIZE);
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
              "scrollbar-none min-w-0 w-full overflow-y-auto [&_[cmdk-list-sizer]]:w-full",
              mobile
                ? "max-h-[55dvh] flex-1"
                : "max-h-[calc(90dvh-5.5rem)]",
            )}
            onScroll={(event) => {
              const list = event.currentTarget;
              if (
                canLoadMore &&
                list.scrollHeight - list.scrollTop - list.clientHeight <= 200
              )
                loadMore();
            }}
          >
            <CommandEmpty>No projects found.</CommandEmpty>
            {visibleProjects.map((project) => {
              const pinned = pinnedProjectIds.has(project.id);
              return (
                <div
                  key={project.id}
                  className="min-h-11 w-full border-b border-border/60 last:border-b-0"
                >
                  <CommandItem
                    value={project.id}
                    onSelect={() => {
                      setSelectedProjectId(project.id);
                      close();
                    }}
                    title={project.name.length > 40 ? project.name : undefined}
                    className="min-h-11 min-w-0 w-full cursor-pointer rounded-none py-0 pl-3 pr-0"
                  >
                    <span className="min-w-0 flex-1 truncate">
                      {project.name}
                    </span>
                    {project.id === selectedProjectId ? (
                      <Check className="h-4 w-4 shrink-0 text-brand-icon" />
                    ) : null}
                    <button
                      type="button"
                      className={cn(
                        "flex h-11 w-9 shrink-0 cursor-pointer items-center justify-center rounded-none hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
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
                  </CommandItem>
                </div>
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
            navigate(PROJECT_EDIT_ROUTE);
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
    <button
      type="button"
      className={cn(
        "flex items-center text-sidebar-foreground transition-colors",
        open ? "bg-sidebar-accent" : "hover:bg-sidebar-accent",
        collapsed
          ? "mx-auto h-11 w-11 justify-center rounded-full"
          : mobile
            ? "min-h-12 w-full gap-3 rounded-xl px-3 text-[15px] font-medium"
            : "w-full gap-2 rounded-l-full px-2.5 py-1.5 text-sm font-normal",
      )}
      title={
        selectedProject && selectedProject.name.length > 40
          ? selectedProject.name
          : undefined
      }
      aria-label={collapsed ? (selectedProject?.name ?? "Project") : undefined}
      aria-expanded={open}
      aria-controls={mobile ? "mobile-project-picker" : undefined}
      onClick={
        mobile
          ? () => {
              const nextOpen = !open;
              setOpen(nextOpen);
              setContentReady(nextOpen);
              if (!nextOpen) {
                setQuery("");
                setVisibleCount(PROJECT_PAGE_SIZE);
                setHighlightedProjectId("");
              }
            }
          : undefined
      }
    >
      <FolderKanban className="h-5 w-5 shrink-0 text-brand-icon" />
      {!collapsed ? (
        <span className="min-w-0 flex-1 truncate text-left">
          {selectedProject?.name ?? DEFAULT_PROJECT_NAME}
        </span>
      ) : null}
      {!collapsed ? (
        mobile && open ? (
          <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />
        )
      ) : null}
    </button>
  );

  if (mobile) {
    return (
      <>
        <div className={cn("overflow-hidden rounded-xl", open && "bg-muted/20")}>
          {trigger}
          {open ? (
            <div
              id="mobile-project-picker"
              className="mx-1 mb-1 flex min-h-0 flex-col overflow-hidden rounded-lg border border-border bg-popover"
            >
              {projectPicker}
            </div>
          ) : null}
        </div>
        <CreateProjectDialog
          open={createOpen}
          onOpenChange={setCreateOpen}
          onCreated={() => navigate(PROJECT_EDIT_ROUTE)}
        />
      </>
    );
  }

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
          }
        }}
      >
        <PopoverTrigger asChild>
          {trigger}
        </PopoverTrigger>
        <PopoverContent
          side="right"
          align="start"
          arrow
          onOpenAutoFocus={() => setContentReady(true)}
          className="flex max-h-[90dvh] w-96 flex-col overflow-hidden p-0 shadow-lg"
        >
          {projectPicker}
        </PopoverContent>
      </Popover>
      <CreateProjectDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        onCreated={() => navigate(PROJECT_EDIT_ROUTE)}
      />
    </>
  );
}
