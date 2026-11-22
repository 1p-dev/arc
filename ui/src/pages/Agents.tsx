import { MessageCircle, Loader2, Plus, ChevronLeft, ChevronRight, FolderOpen, Globe, Users } from "lucide-react";
import PageHeader from "@/components/PageHeader";
import EmptyState from "@/components/EmptyState";
import { RowActionsContextMenu, RowActionsDropdown, type RowAction } from "@/components/RowActionsMenu";
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { DragDropContext, Droppable, Draggable, type DropResult } from "@hello-pangea/dnd";
import { useHeaderSearch } from "@/contexts/HeaderSearchContext";
import { useSession } from "@/contexts/SessionContext";
import { useAgentsMonitor } from "@/monitors/hooks";
import { useAgentUsage, rankAgentsByUsage } from "@/hooks/useAgentUsage";
import { useAllTags, reorderTagsRpc } from "@/monitors/hooks";

import { fuzzyMatch } from "@/lib/fuzzy-match";
import { AgentAvatarLock } from "@/components/AgentAvatarLock";
import { AgentAvatarProviderBadge } from "@/components/AgentAvatarProviderBadge";
import { GatewayContext } from "@/gateway/store";
import PageShell from "@/components/PageShell";
import { PageBackButton } from "@/components/shell/PageBackButton";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { defineAssist } from "@/site-assist/schema";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { useProject } from "@/contexts/ProjectContext";
import { isEntityInProject, useProjectLinksState } from "@/hooks/useProjectLinks";
import { EMPTY_STATE_BUTTON_SIZE, ProjectScopedEmptyState } from "@/components/ProjectScopedEmptyState";
import { agentsKind } from "@/components/projects/add-existing-kinds";
import { useAddExisting } from "@/components/projects/AddExistingSheet";
import {
  ResponsiveTab,
  ResponsiveTabHeader,
  TabHeaderOverflow,
} from "@/components/ui/responsive-tab-header";
import { AgentChatButton } from "@/components/AgentChatButton";
import { useStartAgentChat } from "@/hooks/useStartAgentChat";
import { startAgentForgeSession } from "@/lib/agent-forge-session";
import { harnessCardLine } from "@/lib/harness-agents";
import { toast } from "sonner";
import { canChatWithAgent, isRemoteAgent } from "@/lib/agent-detail-policy";
import { RemoteAgentBadge } from "@/components/agents/RemoteAgentBadge";
import { Button } from "@/components/ui/button";
import { ALL_AGENTS_INSTRUCTIONS_ROUTE } from "./agents/agents-routes";
import { ProjectActionGuardTooltip } from "@/components/ProjectActionGuardTooltip";
import { useProjectActionGuard } from "@/hooks/useProjectActionGuard";

const AGENTS_ASSIST_DEF = defineAssist({
  id: "agents",
  title: "Agents",
  coverage: {
    level: "partial",
    notes:
      "Building a new agent is fully supported (through Forge). Editing an existing agent lives on its " +
      "own detail page, which has its own inline chat and no assist panel, so changes there go through " +
      "Forge or are done by the operator on that page.",
  },
  summary:
    "The Agents gallery: the selected project's agents by default, or every agent when All projects is " +
    "on, filtered by tag and sorted by recent use. New agent opens Forge. The assistant " +
    "can build an agent here and help the operator find the right one; per-agent editing happens on the " +
    "agent's own detail page.",
  skills: ["ui-agents"],
  panel: {
    title: "Agents",
    placeholder: "Ask about your agents…",
    greeting: "I can build you a new agent or help you find the right one for a job.",
  },
  prompts: [
    {
      id: "build-agent",
      label: "Build me an agent",
      mode: "draft",
      prompt:
        "Help me build a new agent. Ask me what I want it to do, then set it up -- name, role, the " +
        "tools and skills it needs.",
    },
    {
      id: "which-agent",
      label: "Which agent should I use?",
      prompt:
        "Help me pick the right agent for a task. Ask what I'm trying to do, then point me at the best " +
        "fit from my team (or offer to build one if there's no good match).",
    },
  ],
});

// Soft bg + matching text pairs for tag chips. Each tag name maps
// deterministically to one pair so the same tag is always the same colour
// across cards, with just enough tint to read as a label rather than chrome.
const TAG_COLORS = [
  "bg-sky-100 text-sky-700",
  "bg-teal-100 text-teal-700",
  "bg-purple-100 text-purple-700",
  "bg-amber-100 text-amber-700",
  "bg-rose-100 text-rose-700",
  "bg-emerald-100 text-emerald-700",
  "bg-indigo-100 text-indigo-700",
  "bg-orange-100 text-orange-700",
];

const PAGE_SIZE = 24;

/**
 * The room a card keeps under a composed picture for its title. A composed picture leaves a margin of about a fifth of
 * its height around its mark, which takes up most of what the title needs, so this is the rest, in rem so it holds at
 * the card's narrowest.
 */
const CARD_TITLE_ROOM = "h-[calc(100%-2.5rem)]";

const AGENTS_LEAD =
  "Train an agent for a particular job and let it build up its own process, experience and "
  + "knowledge as it goes. In Player One, the agents you train are yours to keep for good.";

/** Stable subtle colour for a tag chip, hashed from the tag name. */
function tagColor(tag: string): string {
  let h = 0;
  for (let i = 0; i < tag.length; i++) h = (h * 31 + tag.charCodeAt(i)) >>> 0;
  return TAG_COLORS[h % TAG_COLORS.length];
}

function displayName(agent: { id: string; name?: string }): string {
  return agent.name || agent.id;
}

/** Compact relative time for an agent's last chat-start (e.g. "3h ago"). */
function formatLastUsed(ts: number): string {
  if (!ts) return "";
  const diff = Date.now() - ts;
  if (diff < 60_000) return "just now";
  const mins = Math.floor(diff / 60_000);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(ts).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}
// Tab pill

function TabPill({
  active,
  label,
  count,
  onClick,
  isDragging,
  measureOnly,
}: {
  active: boolean;
  label: string;
  count: number | null;
  onClick: () => void;
  isDragging?: boolean;
  measureOnly?: boolean;
}) {
  return (
    // No styling of its own: the strip looks the same here as everywhere else.
    // Dragging is the one visual difference, because only this strip reorders.
    <ResponsiveTab
      active={active}
      count={count}
      aria-pressed={active}
      aria-hidden={measureOnly || undefined}
      tabIndex={measureOnly ? -1 : undefined}
      onClick={onClick}
      className={isDragging ? "bg-card opacity-70 shadow-md" : undefined}
    >
      {label}
    </ResponsiveTab>
  );
}

type AgentFilterTab = {
  id: string;
  label: string;
  count: number | null;
  draggable: boolean;
};

const FILTER_RESIZE_DEBOUNCE_MS = 50;
const FILTER_OVERFLOW_WIDTH_MOBILE_PX = 44;
const FILTER_OVERFLOW_WIDTH_DESKTOP_PX = 32;
const FILTER_GAP_FALLBACK_PX = 20;

function AgentFilterTabs({
  activeTab,
  allCount,
  tabs,
  overflowOpen,
  onOverflowOpenChange,
  onSelect,
}: {
  activeTab: string;
  allCount: number | null;
  tabs: AgentFilterTab[];
  overflowOpen: boolean;
  onOverflowOpenChange: (open: boolean) => void;
  onSelect: (tab: string) => void;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const allTabRef = useRef<HTMLDivElement>(null);
  const measurementRefs = useRef(new Map<string, HTMLDivElement>());
  const [visibleCount, setVisibleCount] = useState(tabs.length);

  useLayoutEffect(() => {
    const list = listRef.current;
    const allTab = allTabRef.current;
    const viewport = list?.closest<HTMLElement>("[data-tab-header-tabs]")?.parentElement;
    if (!viewport || !list || !allTab) return;

    const measure = () => {
      const available = viewport.clientWidth;
      if (available <= 0) {
        setVisibleCount((current) => current === tabs.length ? current : tabs.length);
        return;
      }

      const measuredGap = Number.parseFloat(window.getComputedStyle(list).columnGap);
      const gap = Number.isFinite(measuredGap) ? measuredGap : FILTER_GAP_FALLBACK_PX;
      const itemWidths = tabs.map((tab) => measurementRefs.current.get(tab.id)?.offsetWidth ?? 0);
      const overflowWidth = window.matchMedia?.("(min-width: 640px)").matches
        ? FILTER_OVERFLOW_WIDTH_DESKTOP_PX
        : FILTER_OVERFLOW_WIDTH_MOBILE_PX;
      const fullWidth = allTab.offsetWidth
        + itemWidths.reduce((total, width) => total + width, 0)
        + gap * tabs.length;

      let nextVisibleCount = tabs.length;
      if (fullWidth > available) {
        nextVisibleCount = 0;
        let used = allTab.offsetWidth + overflowWidth + gap;
        for (const width of itemWidths) {
          const nextUsed = used + width + gap;
          if (nextUsed > available) break;
          used = nextUsed;
          nextVisibleCount += 1;
        }
      }

      setVisibleCount((current) => current === nextVisibleCount ? current : nextVisibleCount);
    };

    let resizeTimer: number | undefined;
    const scheduleMeasure = () => {
      window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(measure, FILTER_RESIZE_DEBOUNCE_MS);
    };

    measure();
    const observer = new ResizeObserver(scheduleMeasure);
    observer.observe(viewport);
    observer.observe(allTab);
    for (const element of measurementRefs.current.values()) observer.observe(element);

    return () => {
      window.clearTimeout(resizeTimer);
      observer.disconnect();
    };
  }, [tabs]);

  const visibleTabs = tabs.slice(0, visibleCount);
  const overflowTabs = tabs.slice(visibleCount);
  const visibleDraggableTabs = visibleTabs.filter((tab) => tab.draggable);
  const visibleUntagged = visibleTabs.find((tab) => !tab.draggable);

  useEffect(() => {
    if (overflowTabs.length === 0 && overflowOpen) onOverflowOpenChange(false);
  }, [onOverflowOpenChange, overflowOpen, overflowTabs.length]);

  return (
    <div ref={listRef} className="relative flex min-w-max items-stretch">
      <div ref={allTabRef} data-agent-filter-leading>
        <TabPill
          active={activeTab === "All"}
          label="All"
          count={allCount}
          onClick={() => onSelect("All")}
        />
      </div>

      {visibleDraggableTabs.length > 0 ? (
        <Droppable droppableId="tag-tabs" direction="horizontal">
          {(provided) => (
            <div
              ref={provided.innerRef}
              {...provided.droppableProps}
              className="flex items-stretch"
            >
              {visibleDraggableTabs.map((tab, index) => (
                <Draggable key={tab.id} draggableId={tab.id} index={index}>
                  {(dragProvided, snapshot) => (
                    <div
                      ref={dragProvided.innerRef}
                      {...dragProvided.draggableProps}
                      {...dragProvided.dragHandleProps}
                    >
                      <TabPill
                        active={activeTab === tab.id}
                        label={tab.label}
                        count={tab.count}
                        onClick={() => onSelect(tab.id)}
                        isDragging={snapshot.isDragging}
                      />
                    </div>
                  )}
                </Draggable>
              ))}
              {provided.placeholder}
            </div>
          )}
        </Droppable>
      ) : null}

      {visibleUntagged ? (
        <TabPill
          active={activeTab === visibleUntagged.id}
          label={visibleUntagged.label}
          count={visibleUntagged.count}
          onClick={() => onSelect(visibleUntagged.id)}
        />
      ) : null}

      {overflowTabs.length > 0 ? (
        <TabHeaderOverflow
          label="More agent filters"
          open={overflowOpen}
          onOpenChange={onOverflowOpenChange}
        >
          <div className="flex flex-col">
            {overflowTabs.map((tab) => (
              <ResponsiveTab
                key={tab.id}
                placement="menu"
                active={activeTab === tab.id}
                count={tab.count}
                aria-pressed={activeTab === tab.id}
                onClick={() => onSelect(tab.id)}
              >
                {tab.label}
              </ResponsiveTab>
            ))}
          </div>
        </TabHeaderOverflow>
      ) : null}

      <div
        aria-hidden="true"
        className="pointer-events-none fixed left-0 top-0 invisible flex items-stretch"
      >
        {tabs.map((tab) => (
          <div
            key={tab.id}
            ref={(element) => {
              if (element) measurementRefs.current.set(tab.id, element);
              else measurementRefs.current.delete(tab.id);
            }}
            data-agent-filter-measure={tab.id}
          >
            <TabPill
              active={activeTab === tab.id}
              label={tab.label}
              count={tab.count}
              onClick={() => undefined}
              measureOnly
            />
          </div>
        ))}
      </div>
    </div>
  );
}
// Main page

export default function Agents() {
  useAssistDefinition(AGENTS_ASSIST_DEF, "page");
  const { ready } = useProject();
  if (!ready) {
    return (
      <PageShell>
        <div role="status" className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading project scope...
        </div>
      </PageShell>
    );
  }
  return <ResolvedAgents />;
}

function ResolvedAgents() {
  const navigate = useNavigate();
  const gw = useContext(GatewayContext);
  const { resetChat } = useSession();
  const startAgentChat = useStartAgentChat();
  const { data, loading, error } = useAgentsMonitor();
  const projectContext = useProject();
  const {
    enabled: projectsEnabled,
    selectedProject,
    allProjects,
    lastProjectId,
    requireProjectId,
    scopeProjectId,
  } = projectContext;
  const createAgentGuard = useProjectActionGuard("create");
  const { membership: projectLinks, ready: projectLinksReady, reload: reloadProjectLinks } = useProjectLinksState("agent");
  const allAgents = useMemo(() => data?.agents ?? [], [data?.agents]);
  const { query } = useHeaderSearch();
  const { tags: allTags, refetch: refetchTags } = useAllTags();
  // The tag filter is a route: /agents/tag/<tag>, with All at /agents. Nested
  // under /tag/ because /agents/:name is the agent detail page -- a bare
  // /agents/<tag> would be indistinguishable from an agent called <tag>.
  const [searchParams] = useSearchParams();
  const { tag: routeTag } = useParams();
  const activeTab = routeTag ? decodeURIComponent(routeTag) : "All";
  const setActiveTab = useCallback((tab: string) => {
    // Keep the page's query (view, scope). Dropping it reverted the scope,
    // which could empty the very tag being selected and bounce back to All.
    const query = searchParams.toString();
    const base = tab === "All" ? "/agents" : `/agents/tag/${encodeURIComponent(tab)}`;
    navigate(`${base}${query ? `?${query}` : ""}`);
  }, [navigate, searchParams]);
  const [page, setPage] = useState(0);
  const [filterOverflowOpen, setFilterOverflowOpen] = useState(false);
  // Stops a context-menu-dismissing click from also opening the card's agent.
  const menuClosedAtRef = useRef(0);

  // Sort by usage: main pinned first, then most-used (recency + frequency),
  // then unused agents alphabetically. Mirrors the chat agent selector so the
  // operator sees the same "who I actually work with" ordering everywhere.
  const { usage } = useAgentUsage();
  const projectScopeReady = scopeProjectId === undefined
    || (projectLinksReady && projectLinks !== null);
  const projectScopeLoading = scopeProjectId !== undefined && !projectLinksReady;
  const projectScopeUnavailable = scopeProjectId !== undefined
    && projectLinksReady
    && projectLinks === null;
  const sorted = useMemo(
    () => {
      if (!projectScopeReady) return [];
      return rankAgentsByUsage(allAgents, usage, ["main", "general", "passthrough"])
        .filter((agent) => (
          scopeProjectId === undefined
          || isEntityInProject(projectLinks, agent.id, scopeProjectId)
        ));
    },
    [allAgents, projectLinks, projectScopeReady, scopeProjectId, usage],
  );

  // Count of untagged agents
  const untaggedCount = useMemo(
    () => sorted.filter((a) => !a.tags || a.tags.length === 0).length,
    [sorted],
  );

  // Tag counts derived from the SAME sorted list the filter at line 137
  // uses, so a pill badge and the visible list can never disagree. The
  // server's `agent-tags.list` agentCount lagged after retags and showed
  // "Management 1" while two agents were actually tagged Management.
  const tagCountFromAgents = useMemo(() => {
    const map = new Map<string, number>();
    for (const a of sorted) {
      for (const tag of a.tags ?? []) {
        map.set(tag, (map.get(tag) ?? 0) + 1);
      }
    }
    return map;
  }, [sorted]);

  const visibleTagTabs = useMemo(
    () => projectScopeReady
      ? allTags.filter((tag) => (tagCountFromAgents.get(tag.tag) ?? 0) > 0)
      : allTags,
    [allTags, projectScopeReady, tagCountFromAgents],
  );
  const activeTabAvailable = activeTab === "All"
    || (activeTab === "Untagged"
      ? !projectScopeReady || untaggedCount > 0
      : allTags.some((tag) => tag.tag === activeTab)
        && (!projectScopeReady || (tagCountFromAgents.get(activeTab) ?? 0) > 0));
  const effectiveActiveTab = activeTabAvailable ? activeTab : "All";

  // Filter by active tab
  const visible = useMemo(() => {
    if (effectiveActiveTab === "All") return sorted;
    if (effectiveActiveTab === "Untagged") {
      return sorted.filter((a) => !a.tags || a.tags.length === 0);
    }
    return sorted.filter((a) => a.tags?.includes(effectiveActiveTab));
  }, [effectiveActiveTab, sorted]);

  // Search + paginate
  const filtered = useMemo(() => {
    if (!query) return visible;
    return visible.filter((a) =>
      fuzzyMatch(query, [displayName(a), a.profile?.domain ?? "", a.profile?.strengths ?? "", a.id]),
    );
  }, [visible, query]);

  const totalPages = Math.ceil(filtered.length / PAGE_SIZE);
  const agents = useMemo(
    () => filtered.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE),
    [filtered, page],
  );

  // Reset page when tab or query changes
  useEffect(() => setPage(0), [activeTab, allProjects, query, scopeProjectId]);

  // If the active tag disappears or has no agents in the effective project
  // scope, remove the empty tab and return to All.
  useEffect(() => {
    // replace: landing on a tag that has since emptied should not leave a dead
    // URL in history for Back to return to.
    if (!activeTabAvailable) {
      const query = searchParams.toString();
      navigate(`/agents${query ? `?${query}` : ""}`, { replace: true });
    }
  }, [activeTabAvailable, navigate, searchParams]);

  // Drag reorder handler
  const handleTabDragEnd = useCallback(
    (result: DropResult) => {
      if (!result.destination) return;
      const visibleOrder = visibleTagTabs.map((tag) => tag.tag);
      const [moved] = visibleOrder.splice(result.source.index, 1);
      visibleOrder.splice(result.destination.index, 0, moved);
      const visibleTags = new Set(visibleOrder);
      let visibleIndex = 0;
      const reordered = allTags.map((tag) => (
        visibleTags.has(tag.tag) ? visibleOrder[visibleIndex++] : tag.tag
      ));
      reorderTagsRpc(gw, reordered).then(() => refetchTags()).catch(console.error);
    },
    [allTags, gw, refetchTags, visibleTagTabs],
  );

  const headerNewAgentRef = useRef<HTMLButtonElement>(null);
  const startNewAgent = useCallback(async () => {
    if (createAgentGuard.disabled) return;
    const projectId = projectsEnabled ? requireProjectId() : lastProjectId;
    if (!projectId) return;
    try {
      await startAgentForgeSession({
        gateway: gw,
        projectsEnabled,
        projectId,
        resetChat,
        navigate,
      });
    } catch (error) {
      toast.error(
        error instanceof Error
          ? `Could not start Agent Forge in this Project: ${error.message}`
          : "Could not start Agent Forge in this Project.",
      );
    }
  }, [createAgentGuard.disabled, gw, lastProjectId, navigate, projectsEnabled, requireProjectId, resetChat]);

  // The header's compact button, or the empty state's in the size of its row.
  const newAgent = (place: "header" | "empty") => (
    <ProjectActionGuardTooltip reason={createAgentGuard.reason}>
      <Button
        ref={place === "header" ? headerNewAgentRef : undefined}
        type="button"
        size={place === "header" ? "sm" : EMPTY_STATE_BUTTON_SIZE}
        className={place === "header" ? "h-8 gap-1.5 px-3 text-xs" : undefined}
        onClick={() => void startNewAgent()}
        disabled={createAgentGuard.disabled}
      >
        <Plus aria-hidden="true" className="h-3.5 w-3.5" strokeWidth={2.5} />
        New agent
      </Button>
    </ProjectActionGuardTooltip>
  );
  const existingAgents = useMemo(() => agentsKind(allAgents), [allAgents]);
  const addExisting = useAddExisting(existingAgents, {
    makeWith: "New agent",
    onAdded: reloadProjectLinks,
    returnFocus: () => headerNewAgentRef.current,
  });
  // A project with no agents: the empty state's row has a New agent of its own, so the header's goes while it
  // shows, at every width, and a phone is not shown two.
  const projectEmpty = !loading && !error && projectScopeReady && agents.length === 0 && !query
    && effectiveActiveTab === "All" && projectsEnabled && !allProjects;

  // Lead with what an agent IS. The old copy described the page's controls,
  // which only helps someone who already knew why they wanted one.
  const pageDescription = !projectsEnabled
    ? AGENTS_LEAD
    : allProjects
      ? `${AGENTS_LEAD} Showing agents from every project.`
      : `${AGENTS_LEAD} Showing agents in ${selectedProject?.name ?? "the selected project"}.`;
  const filterTabs = useMemo<AgentFilterTab[]>(() => [
    ...visibleTagTabs.map((tag) => ({
      id: tag.tag,
      label: tag.tag,
      count: projectScopeReady ? (tagCountFromAgents.get(tag.tag) ?? 0) : null,
      draggable: true,
    })),
    ...(untaggedCount > 0 ? [{
      id: "Untagged",
      label: "Untagged",
      count: untaggedCount,
      draggable: false,
    }] : []),
  ], [projectScopeReady, tagCountFromAgents, untaggedCount, visibleTagTabs]);
  const selectTab = (tab: string) => {
    setFilterOverflowOpen(false);
    setActiveTab(tab);
  };

  return (
    <PageShell
      fullBleedHeader
      pageHeader={(
        <PageHeader
          icon={Users}
          title="Agents"
          description={pageDescription}
          titleAction={(
            <AssistExplainButton
              prompt="Explain what agents are in Player One: what training one for a particular job means, how its own process, experience and knowledge build up over time, and when I should make a new one."
              title="Help with agents"
            />
          )}
          actions={projectEmpty ? undefined : newAgent("header")}
        />
      )}
      stickyHeader={(
        <>
        <DragDropContext onDragEnd={handleTabDragEnd}>
          <ResponsiveTabHeader
            role="navigation"
            aria-label="Agent filters"
            // A tag route (/agents/tag/<tag>) carries its own way back to the
            // bare list at every width, as the top bar did for every /agents/
            // path (private-repo/1p/plans/ui-shell/, B1 as overturned); /agents itself has
            // nowhere to go.
            leading={routeTag ? <PageBackButton to="/agents" label="Back to Agents" className="mr-2" /> : undefined}
            data-assist-surface={`Agents › ${effectiveActiveTab}`}
            persistentActions={(
              <div className="flex items-center gap-2">
                {/* All agents edits the instructions EVERY agent loads, so it
                    sits in the overflow rather than beside the filters: rare,
                    and far-reaching enough that it should not be a stray click. */}
                <RowActionsDropdown
                  ariaLabel="More agent actions"
                  align="end"
                  items={[
                    {
                      key: "all-agents-instructions",
                      label: "All agents",
                      icon: Globe,
                      onSelect: () => navigate(ALL_AGENTS_INSTRUCTIONS_ROUTE),
                    },
                  ]}
                />
              </div>
            )}
          >
            <AgentFilterTabs
              activeTab={effectiveActiveTab}
              allCount={projectScopeReady ? sorted.length : null}
              tabs={filterTabs}
              overflowOpen={filterOverflowOpen}
              onOverflowOpenChange={setFilterOverflowOpen}
              onSelect={selectTab}
            />
          </ResponsiveTabHeader>
        </DragDropContext>
        </>
      )}
    >
      <div className="space-y-6">

      {(loading || projectScopeLoading) && agents.length === 0 && (
        <div className="flex items-center gap-2 text-sm text-muted-foreground py-8 justify-center">
          <Loader2 className="w-4 h-4 animate-spin" />
          {projectScopeLoading ? "Loading project agents..." : "Loading agents..."}
        </div>
      )}

      {!loading && projectScopeUnavailable && (
        <div className="text-sm text-destructive py-8 text-center">
          Could not load this project's agents. Try again shortly.
        </div>
      )}

      {error && allAgents.length === 0 && !projectScopeUnavailable && (
        <div className="text-sm text-destructive py-8 text-center">
          Failed to load agents: {error}
        </div>
      )}

      {!loading && !error && projectScopeReady && agents.length === 0 && query && (
        <EmptyState
          icon={Users}
          title="No agents match"
          description={<>Nothing matched &ldquo;{query}&rdquo;. Try a different search term.</>}
        />
      )}

      {!loading && !error && projectScopeReady && agents.length === 0 && !query && effectiveActiveTab !== "All" && (
        <EmptyState
          icon={Users}
          title={<>No agents in &ldquo;{effectiveActiveTab}&rdquo;</>}
          description={<>Tag an agent with &ldquo;{effectiveActiveTab}&rdquo; or pick a different tab.</>}
        />
      )}

      {projectEmpty && (
        <ProjectScopedEmptyState icon={Users} noun="agents" makes actions={<>{newAgent("empty")}{addExisting.button}</>} />
      )}

      {!loading && !error && projectScopeReady && agents.length === 0 && !query && effectiveActiveTab === "All" && (!projectsEnabled || allProjects) && (
        <EmptyState
          icon={Users}
          title="No agents yet"
          description="Build a new agent to add the first specialist to this installation."
        />
      )}

      {/*
       * Agents grid -- the agent's picture fills the top of its card, with
       * the name and domain on a dark fade at the picture's foot; session
       * status, a description summary and tag chips sit below.
       *
       *   - 2 / 3 / 4 / 5 columns at base / sm / lg / 2xl: the picture
       *     carries the card, so it reads at a small width and a phone
       *     still shows two side by side.
       *   - The card clips its own corners (overflow-hidden), since nothing
       *     straddles its edge any more.
       */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 2xl:grid-cols-5 gap-3 sm:gap-4">
        {agents.map((agent) => {
          const name = displayName(agent);
          const sessionCount = agent.sessions.count;
          const hasActivity = sessionCount > 0;
          const profileStrengths = agent.profile?.strengths;
          // A harness agent says what it runs on where an ordinary agent shows its domain.
          const line = agent.harness ? harnessCardLine(agent.harness) : agent.profile?.domain;
          // The line says nothing new when it repeats the name (the seeded Claude Code agent, on Claude Code).
          const underName = line && line.trim().toLowerCase() !== name.trim().toLowerCase() ? line : undefined;
          const composedTint = agent.harness?.avatarTint;
          const description = profileStrengths
            || agent.profile?.description
            || (agent.isDefault ? "General-purpose assistant for everyday tasks across the platform." : null)
            || "Specialist agent ready to help with focused work in this domain.";
          const usageEntry = usage[agent.id];
          const chatCapable = canChatWithAgent(agent.id);

          const quickChat = () => startAgentChat(agent.id);
          // Right-click menu for the card: open (the card's click action)
          // and the same direct chat action as the visible button.
          const rowActions: RowAction[] = [
            { key: "open", label: "Open", icon: FolderOpen, onSelect: () => navigate(`/agents/${agent.id}`) },
            ...(chatCapable
              ? [{ key: "quick-chat", label: "Quick chat", icon: MessageCircle, onSelect: quickChat }]
              : []),
          ];

          return (
            <RowActionsContextMenu
              key={agent.id}
              items={rowActions}
              onOpenChange={(open) => { if (!open) menuClosedAtRef.current = Date.now(); }}
            >
            <div
              // A surface card with no border; hover lifts it one tier (ui-surfaces).
              className="bg-card rounded-2xl overflow-hidden shadow-surface hover:shadow-raised transition-shadow duration-150 cursor-pointer relative flex flex-col"
              onClick={() => { if (Date.now() - menuClosedAtRef.current < 200) return; navigate(`/agents/${agent.id}`); }}
            >
              {/* The picture fills the top; the fade at its foot carries the
                  name in white whatever the picture or the theme. The picture
                  is never scaled with a transform, which blurs a face. */}
              {/* A picture composed from a mark (a harness agent's, whose roster block names the colour it was drawn on)
                  is drawn whole on that colour and clear of the title, in the room above it: a mark centred in a square
                  crops to the card and would sit under the name, whatever its colour. Every other picture fills the top. */}
              <div
                className="relative aspect-[4/3] overflow-hidden bg-muted"
                style={composedTint ? { backgroundColor: composedTint } : undefined}
                data-card-picture={composedTint ? "composed" : "filled"}
              >
                <img
                  src={getAgentAvatarUrl(agent)}
                  onError={handleAvatarError(agent)}
                  alt={name}
                  className={composedTint
                    ? `absolute inset-x-0 top-0 ${CARD_TITLE_ROOM} w-full object-contain`
                    : "absolute inset-0 h-full w-full object-cover object-[50%_25%]"}
                  draggable={false}
                />
                <div className="absolute inset-0 bg-gradient-to-t from-black/75 via-black/15 to-transparent" aria-hidden="true" />
                {/* Labels at the top left, mirroring the chat button at the top
                    right: the same row height, centred on it, in the same
                    dark glass, so the two corners balance. */}
                {agent.isDefault || agent.sandbox || agent.harness ? (
                  <div className="absolute left-2 top-2 flex h-11 items-center gap-1.5 sm:h-9">
                    {agent.isDefault ? (
                      <span className="rounded-full border border-white/20 bg-black/40 px-2.5 py-1 text-[11px] font-medium leading-none text-white">Main</span>
                    ) : null}
                    {agent.sandbox ? <AgentAvatarLock size="lg" className="!static" /> : null}
                    {agent.harness ? <AgentAvatarProviderBadge harness={agent.harness.id} size="lg" className="!static" /> : null}
                  </div>
                ) : null}
                {chatCapable ? <AgentChatButton
                  agentId={agent.id}
                  agentName={name}
                  appearance="overlay"
                /> : null}
                <div className="absolute inset-x-0 bottom-0 px-3 pb-2.5 text-white">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <h3 className="min-w-0 text-[15px] font-semibold leading-tight truncate drop-shadow-sm">{name}</h3>
                    {/* An agent that runs on a paired installation sits in this
                        gallery like any other, so the card has to say where it
                        runs -- nothing else on it would tell you. */}
                    {isRemoteAgent(agent) ? <RemoteAgentBadge /> : null}
                  </div>
                  {underName && (
                    <div className="mt-0.5 text-[11px] text-white/75 truncate" data-card-subline={agent.harness ? "harness" : "domain"}>
                      {underName}
                    </div>
                  )}
                </div>
              </div>

              {/* Body -- status, description, usage, tags. */}
              <div className="px-3 pt-2.5 pb-3 flex-1 flex flex-col gap-1.5">
                <div className="flex items-center gap-1.5 min-w-0 text-[11px] text-muted-foreground">
                  <span className={`w-1.5 h-1.5 shrink-0 rounded-full ${hasActivity ? "bg-success" : "bg-muted-foreground/30"}`} />
                  <span className="whitespace-nowrap">
                    {hasActivity ? `${sessionCount} session${sessionCount !== 1 ? "s" : ""}` : "Idle"}
                  </span>
                  {usageEntry?.lastUsedAt ? (
                    <span
                      className="truncate text-muted-foreground/70"
                      title={`${usageEntry.count} chat${usageEntry.count !== 1 ? "s" : ""} started`}
                    >
                      · used {formatLastUsed(usageEntry.lastUsedAt)}
                    </span>
                  ) : null}
                </div>
                <p className="text-[12px] text-muted-foreground leading-snug line-clamp-2">
                  {description}
                </p>
                {agent.tags && agent.tags.length > 0 && (
                  <div className="flex flex-wrap gap-1 mt-auto pt-1">
                    {agent.tags.slice(0, 3).map((tag) => (
                      <span key={tag} className={`text-[10px] px-2 py-0.5 rounded-full font-medium ${tagColor(tag)}`}>{tag}</span>
                    ))}
                    {agent.tags.length > 3 && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-muted text-muted-foreground font-medium">+{agent.tags.length - 3}</span>
                    )}
                  </div>
                )}
              </div>
            </div>
            </RowActionsContextMenu>
          );
        })}
      </div>

      {/* Pagination */}
      {totalPages > 1 && (
        <div className="flex items-center justify-center gap-3 pt-2">
          <button
            onClick={() => setPage((p) => Math.max(0, p - 1))}
            disabled={page === 0}
            className="inline-flex items-center gap-1 px-3 py-1.5 text-sm rounded-xl border border-border hover:bg-accent disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
          >
            <ChevronLeft className="w-4 h-4" />
            Prev
          </button>
          <span className="text-sm text-muted-foreground">
            {page + 1} / {totalPages}
          </span>
          <button
            onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
            disabled={page >= totalPages - 1}
            className="inline-flex items-center gap-1 px-3 py-1.5 text-sm rounded-xl border border-border hover:bg-accent disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
          >
            Next
            <ChevronRight className="w-4 h-4" />
          </button>
        </div>
      )}
      </div>
      {addExisting.sheet}
    </PageShell>
  );
}
