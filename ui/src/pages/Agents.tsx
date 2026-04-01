import { MessageCircle, Loader2, Plus, ChevronLeft, ChevronRight } from "lucide-react";
import { useCallback, useContext, useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { DragDropContext, Droppable, Draggable, type DropResult } from "@hello-pangea/dnd";
import { useChat } from "@/contexts/ChatContext";
import { useHeaderSearch } from "@/contexts/HeaderSearchContext";
import { useAgentsMonitor } from "@/monitors/hooks";
import { useAllTags, reorderTagsRpc } from "@/monitors/hooks";
import type { AgentEntry } from "@/monitors/agents";
import { fuzzyMatch } from "@/lib/fuzzy-match";
import { GatewayContext } from "@/gateway/store";
import PageShell from "@/components/PageShell";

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

// ---------------------------------------------------------------------------
// Tab button
// ---------------------------------------------------------------------------

function TabButton({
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
      className={`pb-2.5 text-sm font-medium border-b-2 transition-colors whitespace-nowrap ${
        active
          ? "border-primary text-primary"
          : "border-transparent text-muted-foreground hover:text-foreground"
      } ${isDragging ? "opacity-70" : ""}`}
    >
      {label}
      <span className="ml-1.5 text-[11px] text-muted-foreground/60">{count}</span>
    </button>
  );
}

// ---------------------------------------------------------------------------
// Main page
// ---------------------------------------------------------------------------

export default function Agents() {
  const navigate = useNavigate();
  const gw = useContext(GatewayContext);
  const { openChat } = useChat();
  const { data, loading, error } = useAgentsMonitor();
  const allAgents = data?.agents ?? [];
  const { query } = useHeaderSearch();
  const { tags: allTags, refetch: refetchTags } = useAllTags();
  const [activeTab, setActiveTab] = useState("All");
  const [page, setPage] = useState(0);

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

  // If active tab no longer exists (tag was removed), fall back to All
  useEffect(() => {
    if (activeTab === "All" || activeTab === "Untagged") return;
    if (!allTags.some((t) => t.tag === activeTab)) setActiveTab("All");
  }, [allTags, activeTab]);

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
    <PageShell>
      <div className="space-y-6">

      {/* Tab bar with drag-reorderable tags */}
      <DragDropContext onDragEnd={handleTabDragEnd}>
        <div className="flex items-center gap-4 border-b border-border overflow-x-auto scrollbar-none">
          {/* Fixed: All tab */}
          <TabButton active={activeTab === "All"} label="All" count={sorted.length} onClick={() => setActiveTab("All")} />

          {/* Draggable tag tabs */}
          <Droppable droppableId="tag-tabs" direction="horizontal">
            {(provided) => (
              <div
                ref={provided.innerRef}
                {...provided.droppableProps}
                className="flex items-center gap-4"
              >
                {allTags.map((t, index) => (
                  <Draggable key={t.tag} draggableId={t.tag} index={index}>
                    {(dragProvided, snapshot) => (
                      <div
                        ref={dragProvided.innerRef}
                        {...dragProvided.draggableProps}
                        {...dragProvided.dragHandleProps}
                      >
                        <TabButton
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
            <TabButton active={activeTab === "Untagged"} label="Untagged" count={untaggedCount} onClick={() => setActiveTab("Untagged")} />
          )}

          <div className="flex-1" />
          <button
            onClick={() => navigate("/agents/new")}
            className="mb-2 inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-md bg-primary text-primary-foreground hover:bg-primary/90 transition-colors shrink-0"
          >
            <Plus className="w-4 h-4" />
            New Agent
          </button>
        </div>
      </DragDropContext>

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
        <p className="text-sm text-muted-foreground py-8 text-center">No agents match &ldquo;{query}&rdquo;</p>
      )}

      {!loading && !error && agents.length === 0 && !query && activeTab !== "All" && (
        <p className="text-sm text-muted-foreground py-8 text-center">No agents in &ldquo;{activeTab}&rdquo;</p>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5">
        {agents.map((agent, i) => {
          const name = displayName(agent);
          const sessionCount = agent.sessions.count;
          const hasActivity = sessionCount > 0;
          const emoji = agent.identity?.emoji;

          return (
            <div key={agent.id} className="bg-card rounded-xl border border-border overflow-hidden hover:shadow-md transition-shadow cursor-pointer group relative">
              <div onClick={() => navigate(`/agents/${agent.id}`)} className={`${cardColor(page * PAGE_SIZE + i)} h-44 flex items-center justify-center overflow-hidden`}>
                {agent.identity?.avatarUrl ? (
                  <img src={agent.identity.avatarUrl} alt={name} className="w-full h-full object-cover" />
                ) : (
                  <div className="w-24 h-24 rounded-2xl bg-card/50 backdrop-blur flex items-center justify-center text-3xl font-bold text-foreground/60">
                    {emoji || name[0]?.toUpperCase()}
                  </div>
                )}
              </div>
              <div className="p-4" onClick={() => navigate(`/agents/${agent.id}`)}>
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-semibold text-card-foreground">{name}</h3>
                  <div className="flex items-center gap-1.5">
                    <span className={`w-1.5 h-1.5 rounded-full ${hasActivity ? "bg-success" : "bg-muted-foreground/30"}`} />
                    <span className="text-xs text-muted-foreground">
                      {hasActivity ? `${sessionCount} session${sessionCount !== 1 ? "s" : ""}` : "idle"}
                    </span>
                  </div>
                </div>
                {agent.profile ? (
                  <>
                    <p className="text-xs text-muted-foreground mt-1.5 line-clamp-2">{agent.profile.strengths}</p>
                  </>
                ) : agent.isDefault ? (
                  <>
                    <p className="text-xs text-muted-foreground mt-1.5 line-clamp-2">Your default agent. The first point of contact for conversations, triage, and routing work to specialists.</p>
                    <div className="flex flex-wrap gap-1 mt-2">
                      <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-muted text-muted-foreground">default</span>
                    </div>
                  </>
                ) : (agent.model || agent.heartbeat?.model) ? (
                  <p className="text-xs text-muted-foreground/60 mt-2 font-mono truncate">{agent.model ?? agent.heartbeat?.model}</p>
                ) : null}
                {/* Tag pills */}
                {agent.tags && agent.tags.length > 0 && (
                  <div className="flex flex-wrap gap-1 mt-2">
                    {agent.tags.map((tag) => (
                      <span key={tag} className="text-[10px] px-1.5 py-0.5 rounded-full bg-muted text-muted-foreground">{tag}</span>
                    ))}
                  </div>
                )}
              </div>
              <button
                onClick={(e) => { e.stopPropagation(); openChat(agent.id); }}
                className="absolute top-3 right-3 w-9 h-9 rounded-xl bg-card/80 backdrop-blur border border-border/50 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity hover:bg-card text-muted-foreground hover:text-foreground"
                title={`Chat with ${name}`}
              >
                <MessageCircle className="w-4 h-4" />
              </button>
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
            className="inline-flex items-center gap-1 px-3 py-1.5 text-sm rounded-md border border-border hover:bg-accent disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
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
            className="inline-flex items-center gap-1 px-3 py-1.5 text-sm rounded-md border border-border hover:bg-accent disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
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
