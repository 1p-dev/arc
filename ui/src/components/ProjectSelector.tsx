import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import {
  ChevronDown,
  FolderTree,
  Globe2,
  Pencil,
  Pin,
  Plus,
  X,
} from "lucide-react";
import { useLocation, useNavigate } from "react-router-dom";
import { toast } from "sonner";

import { CreateProjectDialog } from "@/components/projects/CreateProjectDialog";
import { ProjectAvatar } from "@/components/projects/ProjectAvatar";
import { ProjectPathLine } from "@/components/projects/ProjectPathLine";
import { projectTreeIndentClass } from "@/components/projects/project-tree-indent";
import { MAIN_CONTENT_ID } from "@/components/shell/SkipToContent";
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { OverlayScrollbar } from "@/components/OverlayScrollbar";
import { Drawer, DrawerContent, DrawerTitle, DrawerTrigger } from "@/components/ui/drawer";
import { usePresentation } from "@/contexts/PresentationContext";
import { useProject } from "@/contexts/ProjectContext";
import { useIsMobile } from "@/hooks/use-mobile";
import { useInfiniteSentinel } from "@/hooks/useInfiniteSentinel";
import { usePressOutside } from "@/hooks/usePressOutside";
import { useRecentProjects } from "@/hooks/useRecentProjects";
import {
  filterProjectTreeRows,
  projectBreadcrumb,
  projectRowDescription,
  projectTreeRows,
  separatesPinnedGroup,
} from "@/lib/project-tree";
import { ALL_PROJECTS_SCOPE_SENTINEL } from "@/lib/project-scope";
import { isNewChatPath } from "@/lib/chat-routes";
import {
  resolveSidebarAllProjects,
  useSidebarProjectScope,
  writeSidebarProjectScope,
} from "@/lib/sidebar-project-scope";
import {
  PROJECT_DASHBOARD_ROUTE,
  PROJECT_ROUTE,
  shouldOpenProjectDashboardAfterSwitch,
} from "@/lib/project-routes";
import { ALL_PROJECTS_TRIGGER_CLASS } from "@/lib/all-projects-tone";
import { cn } from "@/lib/utils";
import {
  SIDEBAR_PANEL_CMDK_SELECTED,
  SIDEBAR_PANEL_HAIRLINE_BORDER,
  SIDEBAR_PANEL_HAIRLINE_TONE,
  SIDEBAR_PANEL_ROW_HOVER,
  SIDEBAR_PANEL_TONE,
} from "@/components/sidebar/panel-tone";

/** How many more rows the list reveals each time its end scrolls near. */
const PROJECT_PAGE_SIZE = 20;
/**
 * How many rows the list opens with: more than the tallest column shows with
 * the sentinel's 300px margin, so opening the picker never chains reveals
 * that redraw the list (operator, 2026-10-27: it blinked on open).
 */
const PROJECT_INITIAL_ROWS = 60;
/** The search field shows once there are more projects than this. */
const PROJECT_SEARCH_THRESHOLD = 20;
const NO_PROJECT_HIGHLIGHT = "__no_project_highlight__";
const PROJECT_HEADER_DARK_CLASS =
  "bg-primary text-primary-foreground shadow-sm ring-1 ring-[hsl(var(--base-white)/0.1)]";
const ALL_PROJECTS_HEADER_CLASS = ALL_PROJECTS_TRIGGER_CLASS;
/**
 * The picker's rows in the filter menu's size (private-repo/1p/plans/ui-shell/ B51, the
 * demo's `.menu-item`): 32px at 13px with 9px corners and a 10px gap, inset
 * in the list's 6px padding. On a phone they stay 44px for the thumb.
 */
const PICKER_ROW =
  "min-h-11 min-w-0 w-full cursor-pointer gap-2.5 rounded-[9px] py-0 text-sm tracking-normal md:min-h-8";
/** The filter menu's hairline (the mock's --hair), inset 12px from the panel's edges. */
const PICKER_HAIRLINE = "mx-1.5 my-2 h-px bg-input";
/** The same hairline on the inline picker's recessed panel, a tone darker so it still reads there (2026-10-27). */
const INLINE_PICKER_HAIRLINE = `mx-1.5 my-2 h-px ${SIDEBAR_PANEL_HAIRLINE_TONE}`;
/**
 * The current project's row: the primary tone, as the shared picker marks its
 * chosen row, kept over the list's own hover and keyboard tone.
 */
const CURRENT_ROW =
  "!bg-primary !text-primary-foreground data-[selected=true]:!bg-primary data-[selected=true]:!text-primary-foreground";
/**
 * The footer New project sits in: pinned under the list, out of its scroll, and lifted off the rows
 * by the raised tier's shadow along its top edge alone (the clip cuts the rest; 3rem clears the
 * tier's 32px glow), with a hairline along that edge. In dark the tier draws its own white hairline
 * there, so the border is light's alone. It stands over the list's own positioned layer, so the
 * shadow falls on the rows (Frank, 2026-11-15: it was easy to miss).
 */
const PICKER_FOOTER =
  "relative z-10 shrink-0 border-t shadow-raised [clip-path:inset(-3rem_0_0_0)] dark:border-t-0";
/**
 * New project: the rows' size, bold in the full text colour. Its focus ring is drawn inside, as a
 * sidebar row's is, since the footer's clip would cut one standing outside.
 */
const FOOTER_ROW =
  "flex min-h-11 w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-[9px] text-left text-sm font-semibold tracking-normal focus-visible:outline-offset-[-2px] md:min-h-8";
/**
 * The row in the sidebar's title row (B75): it fills the row after the
 * sidebar icon, the 26px avatar 4px inside its hover shape and the name 7px
 * after the avatar, in the row's 48px height.
 */
const TITLE_SHELL = "min-w-0 flex-1 gap-[7px] rounded-[9px] py-1 pl-1 pr-2";

/** Moves focus to the new-chat composer textarea when it is mounted and focusable; returns true when focused. */
export function focusNewChatComposer(doc: Document): boolean {
  const scope = doc.getElementById(MAIN_CONTENT_ID) ?? doc;
  const field = scope.querySelector<HTMLTextAreaElement>(".composer-root textarea:not([disabled])");
  if (!field || field.closest("[inert], [hidden], [aria-hidden='true']")) return false;
  field.focus();
  return true;
}

/**
 * Where an arrow key takes the highlight in a searched list: the next row in
 * `step`'s direction that is a stop, from the highlighted row (from before
 * the first row when none is). Undefined at either end.
 */
function nextSearchStop(
  rows: ReadonlyArray<{ id: string; stop: boolean }>,
  current: string,
  step: 1 | -1,
): string | undefined {
  const from = rows.findIndex((row) => row.id === current);
  if (from === -1 && step === -1) return undefined;
  for (let index = from + step; index >= 0 && index < rows.length; index += step) {
    if (rows[index].stop) return rows[index].id;
  }
  return undefined;
}

export interface ProjectListProps {
  /**
   * - `"panel"`: the desktop Projects panel in the list's place (on `bg-sidebar`, no recessed box, 16px inset).
   * - `"inline"`: Compact Sidebar's inline picker below the project selector row.
   * - `"drawer"`: the phone drawer's bottom sheet.
   */
  variant: "panel" | "inline" | "drawer";
  /** Closes the list after a pick or action. */
  onClose: () => void;
  /** Opens the Create project dialog (kept mounted outside the list/panel). */
  onNewProject: () => void;
  /** Whether the infinite scroll sentinel is active (the phone drawer waits for its sheet to open). */
  ready?: boolean;
  /** Focus the search field on open when shown (>20 projects). False on a phone so the keyboard stays down. */
  focusSearch?: boolean;
  /** Custom handler for picking "All projects" (defaults to switching scope in place). */
  onSelectAll?: () => void;
  /** Custom handler for picking a project (defaults to switching scope in place). */
  onSelectProject?: (projectId: string) => void;
  /** Element whose ownerDocument hosts the new-chat composer in inline mode. */
  focusDocRef?: { current: HTMLElement | null };
}

/**
 * The list of projects on its own, without the selector row: All projects, the project tree with pinning and edit
 * controls, search above 20 projects, and "+ New project" at the foot. Reused by the desktop Projects panel and by
 * `ProjectSelector` (Compact Sidebar and the phone drawer).
 */
export function ProjectList({
  variant,
  onClose,
  onNewProject,
  ready = true,
  focusSearch = true,
  onSelectAll,
  onSelectProject,
  focusDocRef,
}: ProjectListProps) {
  const navigate = useNavigate();
  const location = useLocation();
  const {
    enabled,
    projects,
    allProjects,
    lastProjectId,
    pinnedProjectIds,
    canPinProjects,
    setProjectPinned,
    setSelectedProjectId,
    setAllProjects,
  } = useProject();
  const sidebarProjectScope = useSidebarProjectScope();
  const sidebarAllProjects = resolveSidebarAllProjects({
    projectsEnabled: enabled,
    contextAllProjects: allProjects,
    sidebarScopeMode: sidebarProjectScope,
  });
  const [query, setQuery] = useState("");
  const [visibleCount, setVisibleCount] = useState(PROJECT_INITIAL_ROWS);
  const [highlightedProjectId, setHighlightedProjectId] = useState("");
  const [listScrolled, setListScrolled] = useState(false);
  const [pendingPinIds, setPendingPinIds] = useState<Set<string>>(() => new Set());
  const recentProjectUsage = useRecentProjects();
  const searchInputRef = useRef<HTMLInputElement>(null);
  const commandRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const descriptionId = useId();
  const panel = variant === "panel";
  const inline = variant === "inline";

  const treeRows = useMemo(
    () => projectTreeRows(projects, pinnedProjectIds, recentProjectUsage),
    [pinnedProjectIds, projects, recentProjectUsage],
  );
  const filteredProjects = useMemo(
    () => filterProjectTreeRows(treeRows, query),
    [query, treeRows],
  );
  const currentProjectId = sidebarAllProjects ? null : lastProjectId;
  const visibleProjects = filteredProjects.slice(0, visibleCount);
  const canLoadMore = visibleCount < filteredProjects.length;
  const showSearch = projects.length > PROJECT_SEARCH_THRESHOLD;
  const loadMore = useCallback(() => {
    setVisibleCount((current) =>
      Math.min(current + PROJECT_PAGE_SIZE, filteredProjects.length),
    );
  }, [filteredProjects.length]);
  useInfiniteSentinel(sentinelRef, listRef, loadMore, ready && canLoadMore);

  // Take keyboard focus on open: on desktop put it in the search field when shown, on a phone keep it on the list so
  // opening >20 projects does not pop the soft keyboard.
  useEffect(() => {
    if (variant === "drawer") return;
    ((focusSearch ? searchInputRef.current : null) ?? commandRef.current)?.focus({ preventScroll: true });
  }, [focusSearch, variant]);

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
    setVisibleCount(PROJECT_INITIAL_ROWS);
  };

  // While a search is on, the arrow keys step through what it found: All
  // projects, then each row that matched. The ancestors a match keeps above it
  // only say where it sits, so ArrowDown from the search lands on the first
  // match, not on its top-level ancestor as cmdk's own step did.
  const stepThroughMatches = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!query.trim() || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    // An input method choosing characters owns the arrow keys, as cmdk leaves them to it.
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (step === 0) return;
    event.preventDefault();
    const rows = [
      { id: ALL_PROJECTS_SCOPE_SENTINEL, stop: true },
      ...visibleProjects.map((row) => ({ id: row.project.id, stop: !row.context })),
    ];
    const next = nextSearchStop(rows, highlightedProjectId, step);
    if (next === undefined) return;
    setHighlightedProjectId(next);
    Array.from(listRef.current?.querySelectorAll<HTMLElement>("[cmdk-item]") ?? [])
      .find((item) => item.getAttribute("data-value") === next)
      ?.scrollIntoView?.({ block: "nearest" });
  };

  // The picker's dividers stand 8px clear of the rows either side (operator, 2026-10-27).
  const hairline = panel
    ? "mx-2 my-2 h-px bg-sidebar-border"
    : inline
      ? INLINE_PICKER_HAIRLINE
      : PICKER_HAIRLINE;
  const allCurrent = panel && sidebarAllProjects;

  return (
    <>
      <Command
        ref={commandRef}
        tabIndex={-1}
        shouldFilter={false}
        value={highlightedProjectId || NO_PROJECT_HIGHLIGHT}
        onValueChange={setHighlightedProjectId}
        onKeyDown={stepThroughMatches}
        className={cn(
          "h-auto min-h-0 flex-1 rounded-none",
          (inline || panel) && "bg-transparent text-sidebar-foreground outline-none",
        )}
      >
        {showSearch ? (
          <div
            data-testid="project-search-header"
            className={cn(
              "relative z-10 w-full transition-shadow duration-200",
              panel ? "bg-sidebar px-2.5 pb-1" : inline ? cn("pr-1", SIDEBAR_PANEL_TONE) : "bg-popover",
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
                setVisibleCount(PROJECT_INITIAL_ROWS);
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
                  setVisibleCount(PROJECT_INITIAL_ROWS);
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
        <div className="relative isolate flex min-h-0 w-full flex-1 overflow-hidden">
          <CommandList
            ref={listRef}
            className={cn(
              "scrollbar-none min-w-0 w-full overflow-y-auto [&_[cmdk-list-sizer]]:w-full",
              panel
                ? "max-h-none bg-sidebar px-2.5 pb-1 [&_[cmdk-item][data-selected=true]]:bg-sidebar-accent [&_[cmdk-item][data-selected=true]]:text-sidebar-foreground"
                : inline
                  ? cn("max-h-none pr-1", SIDEBAR_PANEL_CMDK_SELECTED)
                  : "max-h-none p-1.5",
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
              data-current-project={allCurrent ? "" : undefined}
              aria-current={allCurrent ? "true" : undefined}
              onPointerLeave={() => setHighlightedProjectId("")}
              onSelect={() => {
                if (onSelectAll) {
                  onClose();
                  onSelectAll();
                  return;
                }
                writeSidebarProjectScope("all");
                setAllProjects(true);
                onClose();
                if (
                  shouldOpenProjectDashboardAfterSwitch(location.pathname, {
                    preserveChatRoutes: true,
                  })
                ) {
                  navigate(PROJECT_DASHBOARD_ROUTE);
                }
              }}
              className={cn(PICKER_ROW, inline ? "px-[9px]" : "px-2", allCurrent && CURRENT_ROW)}
            >
              <FolderTree
                className={cn("h-4 w-4 shrink-0", allCurrent ? "text-primary-foreground" : "text-muted-foreground")}
                aria-hidden="true"
              />
              <span className="min-w-0 flex-1 truncate">All projects</span>
            </CommandItem>
            {/* The scope apart from the projects: a hairline, where the rows
                under it no longer carry dividers of their own. */}
            {visibleProjects.length > 0 ? (
              <div
                data-testid="all-projects-separator"
                className={hairline}
                aria-hidden="true"
              />
            ) : null}
            {visibleProjects.map(({ project, depth }, index) => {
              const pinned = pinnedProjectIds.has(project.id);
              const current = project.id === currentProjectId;
              const description = projectRowDescription(projects, project.id);
              return (
                <Fragment key={project.id}>
                  {/* Under the pinned groups, which a group's top-level project pins. */}
                  {separatesPinnedGroup(visibleProjects, index, pinnedProjectIds) ? (
                    <div
                      data-testid="pinned-projects-separator"
                      className={hairline}
                      aria-hidden="true"
                    />
                  ) : null}
                  {/* No divider under each row: the filter menu's rows stand
                      apart by their hover tone alone (B51). */}
                  <div className="relative w-full">
                    <CommandItem
                      value={project.id}
                      data-project-tree-depth={depth}
                      aria-describedby={
                        description ? `${descriptionId}-${project.id}` : undefined
                      }
                      data-current-project={current ? "" : undefined}
                      aria-current={current ? "true" : undefined}
                      onPointerLeave={() => setHighlightedProjectId("")}
                      onSelect={() => {
                        if (onSelectProject) {
                          onClose();
                          onSelectProject(project.id);
                          return;
                        }
                        writeSidebarProjectScope("project");
                        setSelectedProjectId(project.id);
                        onClose();
                        if (
                          shouldOpenProjectDashboardAfterSwitch(location.pathname)
                        ) {
                          navigate(PROJECT_DASHBOARD_ROUTE);
                        } else if (inline && isNewChatPath(location.pathname)) {
                          // Closing the inline picker unmounts the focused element; keep focus in the new-chat message box.
                          focusNewChatComposer(focusDocRef?.current?.ownerDocument ?? document);
                        }
                      }}
                      title={project.name.length > 40 ? project.name : undefined}
                      className={cn(
                        PICKER_ROW,
                        "group pr-0",
                        projectTreeIndentClass(depth, inline ? "sidebar" : "popover"),
                        // The current project, highlighted as the shared
                        // picker marks its chosen row (the mock's `.cur`),
                        // over the list's hover tone too.
                        current && CURRENT_ROW,
                      )}
                    >
                      {/* On the current row a glyph takes the row's
                          foreground: the brand tone is the primary, the
                          row's own fill, so it vanished there. An initials
                          tile or an image keeps its own colours, as the
                          mock's current row keeps its tile. */}
                      <ProjectAvatar project={project} size="sm" tone={current ? "inherit" : "brand"} />
                      {/* On desktop the name runs to the row's inset and the
                          controls float over its end, so they take room only
                          while the row is hovered or focused; the name then
                          stops short of them. A phone keeps them in the flow,
                          always shown. */}
                      <span
                        data-project-row-name
                        className={cn(
                          "min-w-0 flex-1 truncate md:pr-[9px]",
                          canPinProjects
                            ? "md:group-hover:pr-16 md:group-focus-within:pr-16"
                            : "md:group-hover:pr-8 md:group-focus-within:pr-8",
                        )}
                      >
                        {project.name}
                      </span>
                      {/* A pinned child stays under its parent, so its pin
                          shows on the row; a pinned group says so by
                          standing first. The row's own controls take its
                          place while they show. */}
                      {pinned && depth > 0 ? (
                        <Pin
                          data-project-pinned-mark
                          aria-hidden="true"
                          className={cn(
                            "hidden h-3.5 w-3.5 shrink-0 fill-current md:mr-[9px] md:block md:group-hover:hidden md:group-focus-within:hidden",
                            current ? "text-primary-foreground/80" : "text-muted-foreground",
                          )}
                        />
                      ) : null}
                      <div
                        data-project-row-controls
                        className={cn(
                          "flex shrink-0 items-center md:absolute md:inset-y-0 md:right-0",
                          "opacity-100 md:opacity-0 md:transition-opacity md:group-hover:opacity-100 md:group-focus-within:opacity-100",
                        )}
                      >
                        <button
                          type="button"
                          className={cn(
                            "flex shrink-0 cursor-pointer items-center justify-center rounded-[9px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                            "h-11 w-11 md:h-8 md:w-8",
                            current
                              ? "text-primary-foreground/80 hover:text-primary-foreground"
                              : "text-muted-foreground hover:text-foreground",
                          )}
                          aria-label={`Edit ${project.name}`}
                          title="Manage project"
                          onClick={(event) => {
                            event.stopPropagation();
                            writeSidebarProjectScope("project");
                            setSelectedProjectId(project.id);
                            onClose();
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
                              "flex shrink-0 cursor-pointer items-center justify-center rounded-[9px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-wait disabled:opacity-60",
                              "h-11 w-11 md:h-8 md:w-8",
                              current
                                ? "text-primary-foreground/80 hover:text-primary-foreground"
                                : pinned
                                  ? "text-primary hover:text-foreground"
                                  : "text-muted-foreground hover:text-foreground",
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
                    {description ? (
                      <span id={`${descriptionId}-${project.id}`} hidden>
                        {description}
                      </span>
                    ) : null}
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

      {/* The footer, pinned under the list with a hairline along its top: one row at the rows' own size, its icon on
          their inset. In the desktop panel it sits on opaque `bg-sidebar` with no box shadow clip. */}
      <div
        data-testid="project-picker-footer"
        className={cn(
          panel
            ? "relative z-10 shrink-0 border-t border-sidebar-border bg-sidebar px-2.5 py-2"
            : PICKER_FOOTER,
          !panel && (inline ? cn("-ml-1 px-1 pt-1", SIDEBAR_PANEL_HAIRLINE_BORDER) : "border-input p-1.5"),
        )}
        onMouseEnter={() => setHighlightedProjectId("")}
      >
        <button
          type="button"
          className={cn(
            FOOTER_ROW,
            panel
              ? "px-2 text-sidebar-foreground hover:bg-sidebar-accent"
              : inline
                ? cn("px-[9px] text-sidebar-foreground", SIDEBAR_PANEL_ROW_HOVER)
                : "px-2 text-popover-foreground hover:bg-accent",
          )}
          onClick={() => {
            onClose();
            onNewProject();
          }}
        >
          <Plus className="h-4 w-4 shrink-0" strokeWidth={2.5} aria-hidden="true" />
          New project
        </button>
      </div>
    </>
  );
}

/**
 * The sidebar's project selector, in its title row (Compact Sidebar and the phone drawer).
 */
export function ProjectSelector({
  onInlineOpenChange,
  wrapRow = (row) => row,
}: {
  onInlineOpenChange?: (open: boolean) => void;
  /** The frame around the row (the sidebar's title row); given null while projects load, so the row keeps its room. */
  wrapRow?: (row: ReactNode) => ReactNode;
} = {}) {
  const navigate = useNavigate();
  const location = useLocation();
  const inDrawer = useIsMobile();
  const desktopWindow = Boolean(usePresentation().desktop);
  const {
    enabled,
    projects,
    loading,
    ready,
    allProjects,
    selectedProject,
  } = useProject();
  const sidebarProjectScope = useSidebarProjectScope();
  const sidebarAllProjects = resolveSidebarAllProjects({
    projectsEnabled: enabled,
    contextAllProjects: allProjects,
    sidebarScopeMode: sidebarProjectScope,
  });
  const [open, setOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [contentReady, setContentReady] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  const inlinePanelRef = useRef<HTMLDivElement>(null);
  const inline = !inDrawer;
  const descriptionId = useId();

  // Every open and close of the inline picker tells the sidebar in the same
  // event, so the picker and the rows it hides change in one render and one
  // frame. An effect told it a render late, and the browser drew the frame
  // between: the picker squeezed above New chat on opening, an empty column on
  // New project (operator, 2026-11-15). The callback is read through a ref so
  // close stays one function and the route effect below runs only on a move.
  const inlineOpenChange = useRef(onInlineOpenChange);
  useLayoutEffect(() => {
    inlineOpenChange.current = onInlineOpenChange;
  });
  const setInlineOpen = useCallback(
    (next: boolean) => {
      setOpen(next);
      inlineOpenChange.current?.(inline && next);
    },
    [inline],
  );

  const close = useCallback(() => {
    setInlineOpen(false);
  }, [setInlineOpen]);

  const inlineOpen = inline && open;
  useEffect(() => () => onInlineOpenChange?.(false), [onInlineOpenChange]);

  // Going anywhere closes the inline picker, as a nav press closes the agent
  // switcher's list.
  useEffect(() => {
    if (inline) close();
  }, [close, inline, location.pathname]);

  // So does a press anywhere but the picker and its row, as the phone's
  // popover closes (operator, 2026-11-15). The row's own press toggles it,
  // and its avatar closes it on the way to the Dashboard.
  usePressOutside(inlineOpen, [rowRef, inlinePanelRef], close);

  if (
    !enabled ||
    loading ||
    !ready ||
    (!allProjects && !selectedProject)
  ) {
    return <>{wrapRow(null)}</>;
  }

  const triggerName = sidebarAllProjects ? "All projects" : selectedProject!.name;
  const headerAvatarUsesIconBox =
    sidebarAllProjects ||
    (selectedProject!.avatar?.kind !== "image" &&
      selectedProject!.avatar?.kind !== "initials");
  // The row's muted line: where the project sits ("Northwind Holding › Europe") when
  // it has a parent, otherwise its description, when it has one. All projects
  // has none. The path is also the trigger's description, as a tree row's is.
  const panelPath = sidebarAllProjects ? "" : projectBreadcrumb(projects, selectedProject!.id);
  const panelDescription =
    sidebarAllProjects || panelPath ? null : selectedProject!.description?.trim() || null;
  const panelPathDescriptionId = `${descriptionId}-trigger`;

  const projectPicker = (
    <ProjectList
      variant={inline ? "inline" : "drawer"}
      onClose={close}
      onNewProject={() => setCreateOpen(true)}
      ready={inline || contentReady}
      focusDocRef={rowRef}
    />
  );

  // The sidebar's row: a 26px round avatar and the hover tone, in the
  // column's 8px gutter. The avatar is the Dashboard button, the name and its
  // line are the picker's trigger. In the drawer the popover anchors to the
  // whole row so it opens below it.
  const dashboardButton = (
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
            (sidebarAllProjects
              ? ALL_PROJECTS_HEADER_CLASS
              : PROJECT_HEADER_DARK_CLASS),
        )}
      >
        {sidebarAllProjects ? (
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
  );

  const triggerButton = (
    <button
      ref={triggerRef}
      type="button"
      data-testid="project-selector-trigger"
      data-sidebar-touch-target
      className="group flex min-w-0 flex-1 cursor-pointer items-center gap-[9px] rounded-[8px] text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      title={triggerName.length > 40 ? triggerName : undefined}
      aria-label={
        sidebarAllProjects
          ? "Choose project. Current scope: All projects"
          : `Choose project. Current project: ${triggerName}`
      }
      aria-describedby={panelPath ? panelPathDescriptionId : undefined}
      aria-expanded={open}
      aria-controls={inline && open ? "project-picker-inline" : undefined}
      // The sheet's DrawerTrigger owns the press there.
      onClick={inline ? () => (open ? close() : setInlineOpen(true)) : undefined}
    >
      <span className="min-w-0 flex-1 leading-[1.2]">
        <span
          className={cn(
            "block truncate text-sm font-medium",
            sidebarAllProjects ? "text-destructive" : "text-sidebar-foreground",
          )}
        >
          {triggerName}
        </span>
        {panelPath ? (
          <>
            {/* The parent stays in sight; the far ancestors give way first. */}
            <ProjectPathLine
              projects={projects}
              projectId={selectedProject!.id}
              className="text-[11px] font-normal text-muted-foreground"
            />
            <span id={panelPathDescriptionId} hidden>
              {projectRowDescription(projects, selectedProject!.id)}
            </span>
          </>
        ) : panelDescription ? (
          <span className="block truncate text-[11px] font-normal text-muted-foreground">
            {panelDescription}
          </span>
        ) : null}
      </span>
      <ChevronDown
        className={cn(
          "h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-150",
          open && "rotate-180",
        )}
        strokeWidth={1.75}
        aria-hidden="true"
      />
    </button>
  );

  const row = (
    <div
      ref={rowRef}
      data-testid="project-selector-shell"
      data-project-selector-variant="panel"
      data-sidekick-no-drag={desktopWindow && inline ? "" : undefined}
      className={cn(
        "flex items-center transition-colors hover:bg-sidebar-accent",
        TITLE_SHELL,
        inline && open && "bg-sidebar-accent",
      )}
    >
      {dashboardButton}
      <span data-testid="project-selector-anchor" className="flex min-w-0 flex-1">
        {inline ? triggerButton : <DrawerTrigger asChild>{triggerButton}</DrawerTrigger>}
      </span>
    </div>
  );

  const createDialog = (
    <CreateProjectDialog
      open={createOpen}
      onOpenChange={setCreateOpen}
    />
  );

  if (inline) {
    return (
      <>
        {wrapRow(row)}
        {open ? (
          <div
            ref={inlinePanelRef}
            id="project-picker-inline"
            data-testid="project-picker-inline"
            // No right padding: the list's scrollbar runs down the panel's own edge, and the rows,
            // search and footer keep their 4px inset themselves (operator, 2026-10-27). It is the
            // column's last child while open, the person's card hidden, so it stands 8px off the
            // foot as it does off either side (operator, 2026-11-15).
            className={cn("mx-2 mb-2 flex min-h-0 flex-1 flex-col rounded-[12px] py-1 pl-1", SIDEBAR_PANEL_TONE)}
            onKeyDown={(event) => {
              if (event.key !== "Escape") return;
              event.preventDefault();
              close();
              triggerRef.current?.focus();
            }}
          >
            {projectPicker}
          </div>
        ) : null}
        {createDialog}
      </>
    );
  }

  // A phone: the one sheet from the bottom, over the Menu (private-repo/1p/plans/mobile-shell/, section 04), where a
  // popover under the title row once opened. The list scrolls inside it under a finger; the sheet closes on a swipe
  // down, a press outside, Escape and the phone's Back.
  return (
    <>
      <Drawer
        open={open}
        onOpenChange={(nextOpen) => {
          setOpen(nextOpen);
          if (!nextOpen) {
            setContentReady(false);
          }
        }}
      >
        {wrapRow(row)}
        <DrawerContent
          data-project-picker-sheet
          aria-describedby={undefined}
          onOpenAutoFocus={() => setContentReady(true)}
          // Not clipped: a clip at the sheet's round corners turns its text grey on Windows, and nothing reaches them.
          className="bg-popover"
        >
          <DrawerTitle className="sr-only">Choose a project</DrawerTitle>
          <div className="flex min-h-0 flex-1 flex-col pt-2">{projectPicker}</div>
        </DrawerContent>
      </Drawer>
      {createDialog}
    </>
  );
}
