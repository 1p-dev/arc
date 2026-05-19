import { MessageCircle, Loader2, Plus, ChevronLeft, ChevronRight, ChevronDown, Users } from "lucide-react";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { DragDropContext, Droppable, Draggable, type DropResult } from "@hello-pangea/dnd";
import { useChat } from "@/contexts/ChatContext";
import { useHeaderSearch } from "@/contexts/HeaderSearchContext";
import { useSession } from "@/contexts/SessionContext";
import { useAgentsMonitor } from "@/monitors/hooks";
import { useAllTags, reorderTagsRpc } from "@/monitors/hooks";

import { fuzzyMatch } from "@/lib/fuzzy-match";
import { AgentAvatarLock } from "@/components/AgentAvatarLock";
import { GatewayContext } from "@/gateway/store";
import PageShell from "@/components/PageShell";
import { getAgentAvatarUrl } from "@/lib/agentAvatar";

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

const PAGE_SIZE = 24;

function cardColor(index: number): string {
  return CARD_COLORS[index % CARD_COLORS.length];
}

function displayName(agent: { id: string; name?: string }): string {
  return agent.name || agent.id;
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
      className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[13px] font-medium transition-colors whitespace-nowrap ${
        active
          ? "bg-primary text-primary-foreground shadow-sm"
          : "bg-muted/60 text-muted-foreground hover:bg-muted hover:text-foreground"
      } ${isDragging ? "opacity-70 shadow-md" : ""}`}
    >
      {label}
      <span className={`text-[11px] tabular-nums ${active ? "text-primary-foreground/70" : "text-muted-foreground/50"}`}>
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
  const navigate = useNavigate();
  const gw = useContext(GatewayContext);
  const { openChat } = useChat();
  const { resetChat } = useSession();
  const { data, loading, error } = useAgentsMonitor();
  const allAgents = data?.agents ?? [];
  const { query } = useHeaderSearch();
  const { tags: allTags, refetch: refetchTags } = useAllTags();
  const [activeTab, setActiveTab] = useState("All");
  const [page, setPage] = useState(0);
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);

  // Sort: default agent first, then alphabetically by name
  const sorted = useMemo(() =>
    [...allAgents].sort((a, b) => {
      if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
      return displayName(a).localeCompare(displayName(b));
    }),
  [allAgents]);

  // Count of untagged agents
  const untaggedCount = useMemo(
    () => sorted.filter((a) => !a.tags || a.tags.length === 0).length,
    [sorted],
  );

  // Full tab list for the overflow dropdown
  const allTabItems = useMemo(() => {
    const items: { key: string; label: string; count: number }[] = [
      { key: "All", label: "All", count: sorted.length },
    ];
    for (const t of allTags) {
      items.push({ key: t.tag, label: t.tag, count: t.agentCount });
    }
    if (untaggedCount > 0) {
      items.push({ key: "Untagged", label: "Untagged", count: untaggedCount });
    }
    return items;
  }, [sorted.length, allTags, untaggedCount]);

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
  useEffect(() => setPage(0), [activeTab, query]);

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

      {/* Page header */}
      <div className="flex items-start gap-3">
        <div className="w-10 h-10 rounded-2xl bg-sidebar-accent flex items-center justify-center shrink-0">
          <Users className="w-5 h-5 text-brand-icon" strokeWidth={2} />
        </div>
        <div className="min-w-0 flex-1">
          <h1 className="text-2xl font-semibold leading-tight">Agents</h1>
          <p className="text-sm text-muted-foreground mt-1">
            Manage your AI agents — open chats, edit configuration, or spin up new agents.
          </p>
        </div>
      </div>

      {/* Tab bar */}
      <div className="flex items-center gap-3">
        <DragDropContext onDragEnd={handleTabDragEnd}>
          <div ref={containerRef} className="flex items-center gap-2 overflow-hidden min-w-0 flex-1">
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
                            count={t.agentCount}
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
              className="inline-flex items-center gap-1 rounded-full px-2.5 py-1.5 text-[13px] font-medium bg-muted/60 text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
            >
              More
              <ChevronDown className={`w-3.5 h-3.5 transition-transform ${moreOpen ? "rotate-180" : ""}`} />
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
          className="inline-flex items-center gap-2 px-5 py-2.5 text-sm font-semibold rounded-full bg-primary text-primary-foreground hover:bg-primary/90 transition-colors shrink-0 shadow-sm"
        >
          <Plus className="w-4 h-4" strokeWidth={2.5} />
          New Agent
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
        <div className="flex flex-col items-center justify-center text-center py-12">
          <div className="w-12 h-12 rounded-2xl bg-sidebar-accent flex items-center justify-center mb-3">
            <Users className="w-6 h-6 text-brand-icon" strokeWidth={1.75} />
          </div>
          <p className="text-sm font-medium text-foreground">No agents match</p>
          <p className="text-xs text-muted-foreground mt-1 max-w-sm">
            Nothing matched &ldquo;{query}&rdquo;. Try a different search term.
          </p>
        </div>
      )}

      {!loading && !error && agents.length === 0 && !query && activeTab !== "All" && (
        <div className="flex flex-col items-center justify-center text-center py-12">
          <div className="w-12 h-12 rounded-2xl bg-sidebar-accent flex items-center justify-center mb-3">
            <Users className="w-6 h-6 text-brand-icon" strokeWidth={1.75} />
          </div>
          <p className="text-sm font-medium text-foreground">No agents in &ldquo;{activeTab}&rdquo;</p>
          <p className="text-xs text-muted-foreground mt-1 max-w-sm">
            Tag an agent with &ldquo;{activeTab}&rdquo; or pick a different tab.
          </p>
        </div>
      )}

      {/*
       * Agents grid — operator feedback: "expand the cards to show more
       * info about them and use full width". The earlier 7-column grid
       * shrank each card so much that the description got truncated to
       * one line and the model was hidden entirely.
       *
       * New layout:
       *   - PageShell uses `maxWidth="full"` so the grid spans edge to
       *     edge (sidebar to page right margin).
       *   - 1 / 2 / 3 / 4 columns at sm / lg / xl / 2xl so each card has
       *     room to breathe and show a multi-line description.
       *   - Card structure: navy banner with the avatar on the left and
       *     name + domain stacked on the right; info-rich white body
       *     with description, model + session pills, and tag chips.
       */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4 gap-5">
        {agents.map((agent) => {
          const name = displayName(agent);
          const sessionCount = agent.sessions.count;
          const hasActivity = sessionCount > 0;
          const profileStrengths = agent.profile?.strengths;
          const profileDomain = agent.profile?.domain;
          const profileDepth = agent.profile?.depth;
          const description = profileStrengths
            || (agent.isDefault ? "General-purpose assistant for everyday tasks across the platform." : null)
            || "Specialist agent ready to help with focused work in this domain.";
          const model = agent.heartbeat?.model || agent.model;

          return (
            <div
              key={agent.id}
              className="bg-card rounded-2xl border border-border overflow-hidden hover:border-brand-icon/40 hover:shadow-[0_8px_24px_-6px_hsl(var(--brand-icon)/0.25)] transition-all cursor-pointer group relative flex flex-col"
              onClick={() => navigate(`/agents/${agent.id}`)}
            >
              {/* Navy banner — avatar left, identity stacked right. */}
              <div
                className="px-5 py-5 flex items-center gap-4 relative"
                style={{ backgroundColor: "hsl(var(--brand-950))" }}
              >
                <div className="shrink-0 w-16 h-16 rounded-full overflow-hidden bg-white/10 ring-2 ring-white/15 shadow-lg">
                  <img
                    src={getAgentAvatarUrl(agent)}
                    alt={name}
                    className="w-full h-full object-cover"
                    draggable={false}
                  />
                </div>
                <div className="min-w-0 flex-1 text-white">
                  <div className="flex items-center gap-2 min-w-0">
                    <h3 className="text-[15px] font-bold truncate leading-tight">{name}</h3>
                    {agent.isDefault && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-white/15 font-semibold tracking-wide uppercase">Default</span>
                    )}
                  </div>
                  {profileDomain && (
                    <div className="text-[12px] text-white/70 truncate mt-0.5">{profileDomain}</div>
                  )}
                  <div className="flex items-center gap-1.5 mt-2">
                    <span className={`w-1.5 h-1.5 rounded-full ${hasActivity ? "bg-success" : "bg-white/30"}`} />
                    <span className="text-[11px] text-white/70 whitespace-nowrap">
                      {hasActivity ? `${sessionCount} session${sessionCount !== 1 ? "s" : ""}` : "Idle"}
                    </span>
                  </div>
                </div>
                {agent.sandbox ? <AgentAvatarLock size="lg" className="!bottom-2 !right-2" /> : null}
                {/* Quick-chat shortcut — hovered out of the corner. */}
                <button
                  onClick={(e) => { e.stopPropagation(); openChat(agent.id); }}
                  className="absolute top-3 right-3 w-9 h-9 rounded-full bg-white/10 backdrop-blur border border-white/15 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity hover:bg-white/20 text-white"
                  title={`Chat with ${name}`}
                >
                  <MessageCircle className="w-4 h-4" />
                </button>
              </div>

              {/* Info body — description + model/depth + tags. */}
              <div className="p-5 flex-1 flex flex-col gap-3">
                <p className="text-[13px] text-muted-foreground leading-relaxed line-clamp-3">
                  {description}
                </p>
                <div className="flex flex-wrap items-center gap-1.5">
                  {model && (
                    <span className="inline-flex items-center px-2.5 py-0.5 rounded-full border border-border text-[11px] font-medium text-muted-foreground bg-transparent">
                      {model}
                    </span>
                  )}
                  {profileDepth && (
                    <span className="inline-flex items-center px-2.5 py-0.5 rounded-full bg-brand-icon/10 text-brand-icon text-[11px] font-semibold capitalize">
                      {profileDepth}
                    </span>
                  )}
                </div>
                {agent.tags && agent.tags.length > 0 && (
                  <div className="flex flex-wrap gap-1 mt-auto pt-1">
                    {agent.tags.slice(0, 3).map((tag) => (
                      <span key={tag} className="text-[10px] px-2 py-0.5 rounded-full bg-muted text-muted-foreground font-medium">{tag}</span>
                    ))}
                    {agent.tags.length > 3 && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-muted text-muted-foreground font-medium">+{agent.tags.length - 3}</span>
                    )}
                  </div>
                )}
              </div>
            </div>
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
