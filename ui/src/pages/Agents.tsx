import { MessageCircle, Loader2, Plus, ChevronLeft, ChevronRight, ChevronDown, FolderOpen, Users } from "lucide-react";
import PageHeader from "@/components/PageHeader";
import EmptyState from "@/components/EmptyState";
import { RowActionsContextMenu, type RowAction } from "@/components/RowActionsMenu";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { DragDropContext, Droppable, Draggable, type DropResult } from "@hello-pangea/dnd";
import { useHeaderSearch } from "@/contexts/HeaderSearchContext";
import { useSession } from "@/contexts/SessionContext";
import { useAgentsMonitor } from "@/monitors/hooks";
import { useAgentUsage, rankAgentsByUsage } from "@/hooks/useAgentUsage";
import { useAllTags, reorderTagsRpc } from "@/monitors/hooks";

import { fuzzyMatch } from "@/lib/fuzzy-match";
import { AgentAvatarLock } from "@/components/AgentAvatarLock";
import { GatewayContext } from "@/gateway/store";
import PageShell from "@/components/PageShell";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { useProject } from "@/contexts/ProjectContext";
import { isEntityInProject, useProjectLinks } from "@/hooks/useProjectLinks";
import { ProjectScopedEmptyState } from "@/components/ProjectScopedEmptyState";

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
    "The Agents gallery: the grid of every agent (the default team plus any the operator has built), " +
    "filtered by tag and sorted by recent use. The '+' opens Forge to build a new agent. The assistant " +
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

const CARD_COLORS = [
  "bg-sky-100",
  "bg-teal-100",
  "bg-purple-100",
  "bg-amber-100",
  "bg-rose-100",
  "bg-emerald-100",
  "bg-indigo-100",
  "bg-orange-100",
];

// Banner wash gradients, mirrored from the dashboard AgentRow so an agent's
// card reads the same on both surfaces. Indexed by the agent's position.
const BANNER_GRADIENTS = [
  "from-sky-400/30 to-sky-600/40",
  "from-teal-400/30 to-teal-600/40",
  "from-purple-400/30 to-purple-600/40",
  "from-amber-400/30 to-amber-600/40",
  "from-rose-400/30 to-rose-600/40",
  "from-emerald-400/30 to-emerald-600/40",
  "from-indigo-400/30 to-indigo-600/40",
  "from-orange-400/30 to-orange-600/40",
];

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

function cardColor(index: number): string {
  return CARD_COLORS[index % CARD_COLORS.length];
}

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
}: {
  active: boolean;
  label: string;
  count: number;
  onClick: () => void;
  isDragging?: boolean;
}) {
  return (
    <button
      onClick={onClick}
      className={`inline-flex items-center gap-1 sm:gap-1.5 rounded-full px-2 sm:px-3 py-1 sm:py-1.5 text-xs sm:text-[13px] font-medium transition-colors whitespace-nowrap ${
        active
          ? "bg-primary text-primary-foreground shadow-sm"
          : "bg-muted/60 text-muted-foreground hover:bg-muted hover:text-foreground"
      } ${isDragging ? "opacity-70 shadow-md" : ""}`}
    >
      {label}
      <span className={`text-[10px] sm:text-[11px] tabular-nums ${active ? "text-primary-foreground/70" : "text-muted-foreground/50"}`}>
        {count}
      </span>
    </button>
  );
}
// Overflow detection hook

function useOverflow(deps: unknown[]) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [overflowing, setOverflowing] = useState(false);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const check = () => setOverflowing(el.scrollWidth > el.clientWidth + 2);
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  return { containerRef, overflowing };
}
// Main page

export default function Agents() {
  useAssistDefinition(AGENTS_ASSIST_DEF, "page");
  const navigate = useNavigate();
  const gw = useContext(GatewayContext);
  const { resetChat, setSelectedAgentId } = useSession();
  const { data, loading, error } = useAgentsMonitor();
  const { enabled: projectsEnabled, selectedProjectId } = useProject();
  const projectLinks = useProjectLinks("agent");
  const allAgents = useMemo(() => data?.agents ?? [], [data?.agents]);
  const { query } = useHeaderSearch();
  const { tags: allTags, refetch: refetchTags } = useAllTags();
  const [activeTab, setActiveTab] = useState("All");
  const [page, setPage] = useState(0);
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);
  // Stops a context-menu-dismissing click from also opening the card's agent.
  const menuClosedAtRef = useRef(0);

  // Sort by usage: main pinned first, then most-used (recency + frequency),
  // then unused agents alphabetically. Mirrors the chat agent selector so the
  // operator sees the same "who I actually work with" ordering everywhere.
  const { usage } = useAgentUsage();
  const sorted = useMemo(
    () => rankAgentsByUsage(allAgents, usage, ["main", "general", "passthrough"])
      .filter((agent) => !projectsEnabled || isEntityInProject(projectLinks, agent.id, selectedProjectId)),
    [allAgents, projectLinks, projectsEnabled, selectedProjectId, usage],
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

  // Full tab list for the overflow dropdown
  const allTabItems = useMemo(() => {
    const items: { key: string; label: string; count: number }[] = [
      { key: "All", label: "All", count: sorted.length },
    ];
    for (const t of allTags) {
      items.push({ key: t.tag, label: t.tag, count: tagCountFromAgents.get(t.tag) ?? (projectsEnabled ? 0 : t.agentCount) });
    }
    if (untaggedCount > 0) {
      items.push({ key: "Untagged", label: "Untagged", count: untaggedCount });
    }
    return items;
  }, [sorted.length, allTags, untaggedCount, tagCountFromAgents, projectsEnabled]);

  // Filter by active tab
  const visible = useMemo(() => {
    if (activeTab === "All") return sorted;
    if (activeTab === "Untagged") return sorted.filter((a) => !a.tags || a.tags.length === 0);
    return sorted.filter((a) => a.tags?.includes(activeTab));
  }, [sorted, activeTab]);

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
  useEffect(() => setPage(0), [activeTab, query, selectedProjectId]);

  // If active tab no longer exists, fall back to All
  useEffect(() => {
    if (activeTab === "All" || activeTab === "Untagged") return;
    if (!allTags.some((t) => t.tag === activeTab)) setActiveTab("All");
  }, [allTags, activeTab]);

  // Overflow detection
  const { containerRef, overflowing } = useOverflow([allTags, sorted.length, untaggedCount]);

  // Close "more" dropdown on outside click
  useEffect(() => {
    if (!moreOpen) return;
    const handler = (e: MouseEvent) => {
      if (moreRef.current && !moreRef.current.contains(e.target as Node)) setMoreOpen(false);
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [moreOpen]);

  // Drag reorder handler
  const handleTabDragEnd = useCallback(
    (result: DropResult) => {
      if (!result.destination) return;
      const reordered = allTags.map((t) => t.tag);
      const [moved] = reordered.splice(result.source.index, 1);
      reordered.splice(result.destination.index, 0, moved);
      reorderTagsRpc(gw, reordered).then(() => refetchTags()).catch(console.error);
    },
    [allTags, gw, refetchTags],
  );

  return (
    <PageShell maxWidth="full">
      <div className="space-y-6">

      <PageHeader
        icon={Users}
        title="Agents"
        description="Manage your AI agents — open chats, edit configuration, or spin up new agents."
      />

      {/* Tab bar */}
      <div className="flex items-center gap-3">
        <DragDropContext onDragEnd={handleTabDragEnd}>
          <div ref={containerRef} className="flex items-center gap-1 sm:gap-2 overflow-hidden min-w-0 flex-1">
            {/* Fixed: All tab */}
            <TabPill active={activeTab === "All"} label="All" count={sorted.length} onClick={() => setActiveTab("All")} />

            {/* Draggable tag tabs */}
            <Droppable droppableId="tag-tabs" direction="horizontal">
              {(provided) => (
                <div
                  ref={provided.innerRef}
                  {...provided.droppableProps}
                  className="flex items-center gap-2"
                >
                  {allTags.map((t, index) => (
                    <Draggable key={t.tag} draggableId={t.tag} index={index}>
                      {(dragProvided, snapshot) => (
                        <div
                          ref={dragProvided.innerRef}
                          {...dragProvided.draggableProps}
                          {...dragProvided.dragHandleProps}
                        >
                          <TabPill
                            active={activeTab === t.tag}
                            label={t.tag}
                            count={tagCountFromAgents.get(t.tag) ?? t.agentCount}
                            onClick={() => setActiveTab(t.tag)}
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

            {/* Fixed: Untagged tab */}
            {untaggedCount > 0 && (
              <TabPill active={activeTab === "Untagged"} label="Untagged" count={untaggedCount} onClick={() => setActiveTab("Untagged")} />
            )}
          </div>
        </DragDropContext>

        {/* Overflow dropdown */}
        {overflowing && (
          <div className="relative shrink-0" ref={moreRef}>
            <button
              onClick={() => setMoreOpen(!moreOpen)}
              className="inline-flex items-center gap-1 rounded-full px-2 sm:px-2.5 py-1 sm:py-1.5 text-xs sm:text-[13px] font-medium bg-muted/60 text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
            >
              More
              <ChevronDown className={`w-3 h-3 sm:w-3.5 sm:h-3.5 transition-transform ${moreOpen ? "rotate-180" : ""}`} />
            </button>
            {moreOpen && (
              <div className="absolute right-0 top-full mt-1.5 z-50 w-48 rounded-lg border border-border bg-popover shadow-lg py-1">
                {allTabItems.map((item) => (
                  <button
                    key={item.key}
                    onClick={() => { setActiveTab(item.key); setMoreOpen(false); }}
                    className={`w-full flex items-center justify-between px-3 py-1.5 text-xs transition-colors ${
                      activeTab === item.key
                        ? "text-primary bg-primary/5 font-medium"
                        : "text-foreground hover:bg-accent/50"
                    }`}
                  >
                    <span className="truncate">{item.label}</span>
                    <span className="text-[10px] text-muted-foreground/50 tabular-nums ml-2">{item.count}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        <button
          onClick={async () => {
            const sessionKey = `agent:main:aa:${crypto.randomUUID()}`;
            resetChat();
            try {
              await gw.request("forge.session.activate", { sessionKey });
            } catch {
              // Best effort. The forge page also retries activation on mount.
            }
            navigate(`/chat/${sessionKey.replaceAll(":", "/")}?forge=gallery`);
          }}
          className="inline-flex items-center gap-1 sm:gap-2 px-2.5 sm:px-5 py-1.5 sm:py-2.5 text-xs sm:text-sm font-semibold rounded-full bg-primary text-primary-foreground hover:bg-primary/90 transition-colors shrink-0 shadow-sm"
        >
          <Plus className="w-3.5 h-3.5 sm:w-4 sm:h-4" strokeWidth={2.5} />
          <span className="hidden sm:inline">New Agent</span>
          <span className="sm:hidden">New</span>
        </button>
      </div>

      {loading && agents.length === 0 && (
        <div className="flex items-center gap-2 text-sm text-muted-foreground py-8 justify-center">
          <Loader2 className="w-4 h-4 animate-spin" />
          Loading agents...
        </div>
      )}

      {error && allAgents.length === 0 && (
        <div className="text-sm text-destructive py-8 text-center">
          Failed to load agents: {error}
        </div>
      )}

      {!loading && !error && agents.length === 0 && query && (
        <EmptyState
          icon={Users}
          title="No agents match"
          description={<>Nothing matched &ldquo;{query}&rdquo;. Try a different search term.</>}
        />
      )}

      {!loading && !error && agents.length === 0 && !query && activeTab !== "All" && (
        <EmptyState
          icon={Users}
          title={<>No agents in &ldquo;{activeTab}&rdquo;</>}
          description={<>Tag an agent with &ldquo;{activeTab}&rdquo; or pick a different tab.</>}
        />
      )}

      {!loading && !error && agents.length === 0 && !query && activeTab === "All" && projectsEnabled && (
        <ProjectScopedEmptyState icon={Users} noun="agents" />
      )}

      {/*
       * Agents grid — same card language as the dashboard AgentRow
       * (navy banner with a gradient wash, a circular avatar straddling
       * the banner/body seam, centred name) so an agent looks identical
       * wherever it appears. The grid card just carries more detail than
       * the dashboard strip: session status, a description summary, and
       * coloured tag chips.
       *
       *   - PageShell uses `maxWidth="full"` so the grid spans edge to
       *     edge (sidebar to page right margin).
       *   - 1 / 2 / 3 columns at base / sm / lg so desktop tops out at a
       *     comfortable three-up row with generous gaps, rather than
       *     squeezing the cards to four-up.
       *   - NO outer overflow-hidden: that would clip the avatar's
       *     bottom half. Only the banner clips, via rounded-t-2xl.
       */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-y-4 sm:gap-y-6 lg:gap-y-8 gap-x-6 sm:gap-x-10 lg:gap-x-14">
        {agents.map((agent, i) => {
          const name = displayName(agent);
          const sessionCount = agent.sessions.count;
          const hasActivity = sessionCount > 0;
          const profileStrengths = agent.profile?.strengths;
          const profileDomain = agent.profile?.domain;
          const description = profileStrengths
            || agent.profile?.description
            || (agent.isDefault ? "General-purpose assistant for everyday tasks across the platform." : null)
            || "Specialist agent ready to help with focused work in this domain.";
          const usageEntry = usage[agent.id];
          const gradient = BANNER_GRADIENTS[i % BANNER_GRADIENTS.length];

          const quickChat = () => {
            // Order matters: resetChat() rescopes to "main", so the
            // agent selection must come after it.
            resetChat();
            setSelectedAgentId(agent.id);
            navigate("/");
          };
          // Right-click menu for the card: open (the card's click action)
          // and the hover-only Quick chat shortcut, which stays.
          const rowActions: RowAction[] = [
            { key: "open", label: "Open", icon: FolderOpen, onSelect: () => navigate(`/agents/${agent.id}`) },
            { key: "quick-chat", label: "Quick chat", icon: MessageCircle, onSelect: quickChat },
          ];

          return (
            <RowActionsContextMenu
              key={agent.id}
              items={rowActions}
              onOpenChange={(open) => { if (!open) menuClosedAtRef.current = Date.now(); }}
            >
            <div
              className="bg-card rounded-2xl border border-border shadow-[0_2px_12px_-4px_hsl(var(--brand-icon)/0.12)] hover:border-brand-icon/40 hover:shadow-[0_8px_24px_-6px_hsl(var(--brand-icon)/0.3)] transition-all duration-200 cursor-pointer group relative flex flex-col"
              onClick={() => { if (Date.now() - menuClosedAtRef.current < 200) return; navigate(`/agents/${agent.id}`); }}
            >
              {/* Navy banner with a gradient wash — clips its own rounded top. */}
              <div className="h-24 rounded-t-2xl relative overflow-hidden" style={{ backgroundColor: "hsl(var(--brand-950))" }}>
                <div className={`absolute inset-0 bg-gradient-to-br ${gradient} opacity-50`} />
              </div>

              {/* Avatar straddling the seam (banner 96px, avatar 72px → top 60px). */}
              <div className="absolute left-1/2 -translate-x-1/2 top-[60px] w-[72px] h-[72px] z-10">
                <img
                  src={getAgentAvatarUrl(agent)}
                  onError={handleAvatarError(agent)}
                  alt={name}
                  className="w-full h-full rounded-full object-cover ring-4 ring-card shadow-md bg-card"
                  draggable={false}
                />
                {agent.sandbox ? <AgentAvatarLock size="lg" /> : null}
              </div>

              {/* Quick-chat shortcut — hovered out of the banner corner. */}
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  quickChat();
                }}
                className="absolute top-3 right-3 w-9 h-9 rounded-full bg-white/10 backdrop-blur border border-white/15 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity hover:bg-white/20 text-white z-10"
                title={`Chat with ${name}`}
              >
                <MessageCircle className="w-4 h-4" />
              </button>

              {/* Body — name, status, description, tags (clears the 36px avatar overlap). */}
              <div className="pt-12 pb-5 px-5 flex-1 flex flex-col items-center text-center gap-2">
                <div className="flex items-center gap-1.5 min-w-0 max-w-full">
                  <h3 className="text-[15px] font-bold text-foreground truncate leading-tight">{name}</h3>
                  {agent.isDefault && (
                    <span className="shrink-0 text-[9px] px-1.5 py-0.5 rounded-full bg-brand-icon/12 text-brand-icon font-semibold tracking-wide uppercase">Default</span>
                  )}
                </div>
                {profileDomain && (
                  <div className="text-[12px] text-muted-foreground/90 truncate max-w-full">{profileDomain}</div>
                )}
                <div className="flex items-center gap-1.5">
                  <span className={`w-1.5 h-1.5 rounded-full ${hasActivity ? "bg-success" : "bg-muted-foreground/30"}`} />
                  <span className="text-[11px] text-muted-foreground whitespace-nowrap">
                    {hasActivity ? `${sessionCount} session${sessionCount !== 1 ? "s" : ""}` : "Idle"}
                  </span>
                </div>
                <p className="text-[12px] text-muted-foreground leading-relaxed line-clamp-2 mt-0.5">
                  {description}
                </p>
                {usageEntry && usageEntry.count > 0 && (
                  <div className="text-[11px] text-muted-foreground/70">
                    {usageEntry.count} chat{usageEntry.count !== 1 ? "s" : ""} started
                    {usageEntry.lastUsedAt ? ` · last used ${formatLastUsed(usageEntry.lastUsedAt)}` : ""}
                  </div>
                )}
                {agent.tags && agent.tags.length > 0 && (
                  <div className="flex flex-wrap justify-center gap-1 mt-auto pt-2">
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

    </PageShell>
  );
}
