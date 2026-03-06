import { MessageCircle, Loader2, Plus } from "lucide-react";
import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useChat } from "@/contexts/ChatContext";
import { useHeaderSearch } from "@/contexts/HeaderSearchContext";
import { useAgentsMonitor } from "@/monitors/hooks";
import type { AgentEntry } from "@/monitors/agents";
import { fuzzyMatch } from "@/lib/fuzzy-match";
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

function cardColor(index: number): string {
  return CARD_COLORS[index % CARD_COLORS.length];
}

function displayName(agent: { id: string; name?: string }): string {
  return agent.name || agent.id;
}

type AgentTab = "workers" | "others";

function isWorkerOrDefault(agent: AgentEntry): boolean {
  return agent.isDefault || agent.profile?.role === "worker" || agent.profile?.role === "coordinator";
}

export default function Agents() {
  const navigate = useNavigate();
  const { openChat } = useChat();
  const { data, loading, error } = useAgentsMonitor();
  const allAgents = data?.agents ?? [];
  const { query } = useHeaderSearch();
  const [tab, setTab] = useState<AgentTab>("workers");

  // Sort: default agent first, then alphabetically by name
  const sorted = useMemo(() =>
    [...allAgents].sort((a, b) => {
      if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
      return displayName(a).localeCompare(displayName(b));
    }),
  [allAgents]);

  const workers = useMemo(() =>
    sorted.filter(isWorkerOrDefault),
  [sorted]);

  const others = useMemo(() =>
    sorted.filter((a) => !isWorkerOrDefault(a)),
  [sorted]);

  const visible = tab === "workers" ? workers : others;

  const agents = useMemo(() => {
    if (!query) return visible;
    return visible.filter((a) =>
      fuzzyMatch(query, [displayName(a), a.profile?.domain ?? "", a.profile?.strengths ?? "", a.id]),
    );
  }, [visible, query]);

  return (
    <PageShell>
      <div className="space-y-6">

      {/* Tab bar */}
      <div className="flex items-center gap-4 border-b border-border">
        {([
          { key: "workers" as const, label: "Workers", count: workers.length },
          { key: "others" as const, label: "Others", count: others.length },
        ]).map(({ key, label, count }) => (
          <button
            key={key}
            onClick={() => setTab(key)}
            className={`pb-2.5 text-sm font-medium border-b-2 transition-colors ${
              tab === key
                ? "border-primary text-primary"
                : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            {label}
            <span className="ml-1.5 text-[11px] text-muted-foreground/60">{count}</span>
          </button>
        ))}
        <div className="flex-1" />
        <button
          onClick={() => navigate("/agents/new")}
          className="mb-2 inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-md bg-primary text-primary-foreground hover:bg-primary/90 transition-colors"
        >
          <Plus className="w-4 h-4" />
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
        <p className="text-sm text-muted-foreground py-8 text-center">No agents match &ldquo;{query}&rdquo;</p>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5">
        {agents.map((agent, i) => {
          const name = displayName(agent);
          const sessionCount = agent.sessions.count;
          const hasActivity = sessionCount > 0;
          const emoji = agent.identity?.emoji;

          return (
            <div key={agent.id} className="bg-card rounded-xl border border-border overflow-hidden hover:shadow-md transition-shadow cursor-pointer group relative">
              <div onClick={() => navigate(`/agents/${agent.id}`)} className={`${cardColor(i)} h-44 flex items-center justify-center overflow-hidden`}>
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
                    <div className="flex flex-wrap gap-1 mt-2">
                      {agent.profile.capabilities.slice(0, 4).map((cap) => (
                        <span key={cap} className="text-[10px] px-1.5 py-0.5 rounded-full bg-muted text-muted-foreground">{cap}</span>
                      ))}
                      {agent.profile.capabilities.length > 4 && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-muted text-muted-foreground/60">+{agent.profile.capabilities.length - 4}</span>
                      )}
                    </div>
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
      </div>

    </PageShell>
  );
}
