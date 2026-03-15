import { useMemo, useCallback } from "react";
import { useSearchParams, useNavigate } from "react-router-dom";
import { Bot, Briefcase, MessageSquare, Zap, Clock, Users, FileText, Search, Loader2, Sparkles } from "lucide-react";
import PageShell from "@/components/PageShell";
import { Skeleton } from "@/components/ui/skeleton";
import { useAgentList, useRecentSessions } from "@/monitors/hooks";
import { useJobList, useOperatorInbox, useSearch } from "@/gateway/jobsApi";
import type { SearchHit } from "@/gateway/jobsApi";
import { useSession, parseAgentIdFromKey } from "@/contexts/SessionContext";
import { sessionTitle, formatAge } from "@/components/SessionRow";

const AGENT_COLOURS = [
  { bg: "bg-sky-100 dark:bg-sky-900/40", text: "text-sky-700 dark:text-sky-300", border: "border-t-sky-400" },
  { bg: "bg-teal-100 dark:bg-teal-900/40", text: "text-teal-700 dark:text-teal-300", border: "border-t-teal-400" },
  { bg: "bg-purple-100 dark:bg-purple-900/40", text: "text-purple-700 dark:text-purple-300", border: "border-t-purple-400" },
  { bg: "bg-amber-100 dark:bg-amber-900/40", text: "text-amber-700 dark:text-amber-300", border: "border-t-amber-400" },
  { bg: "bg-rose-100 dark:bg-rose-900/40", text: "text-rose-700 dark:text-rose-300", border: "border-t-rose-400" },
  { bg: "bg-emerald-100 dark:bg-emerald-900/40", text: "text-emerald-700 dark:text-emerald-300", border: "border-t-emerald-400" },
  { bg: "bg-indigo-100 dark:bg-indigo-900/40", text: "text-indigo-700 dark:text-indigo-300", border: "border-t-indigo-400" },
  { bg: "bg-orange-100 dark:bg-orange-900/40", text: "text-orange-700 dark:text-orange-300", border: "border-t-orange-400" },
];

const MSG_COLOURS = [
  "bg-sky-100 text-sky-700 dark:bg-sky-900/40 dark:text-sky-300",
  "bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300",
  "bg-purple-100 text-purple-700 dark:bg-purple-900/40 dark:text-purple-300",
  "bg-teal-100 text-teal-700 dark:bg-teal-900/40 dark:text-teal-300",
  "bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300",
];

const HIT_TYPE_META: Record<string, { icon: typeof Bot; color: string; badgeBg: string; label: string }> = {
  job: { icon: Briefcase, color: "text-info", badgeBg: "bg-info/15", label: "Job" },
  task: { icon: Zap, color: "text-amber-500", badgeBg: "bg-amber-100 dark:bg-amber-900/30", label: "Task" },
  workspace_file: { icon: FileText, color: "text-rose-500", badgeBg: "bg-rose-100 dark:bg-rose-900/30", label: "File" },
  agent: { icon: Bot, color: "text-purple-500", badgeBg: "bg-purple-100 dark:bg-purple-900/30", label: "Agent" },
  skill: { icon: Sparkles, color: "text-emerald-500", badgeBg: "bg-emerald-100 dark:bg-emerald-900/30", label: "Skill" },
  session: { icon: MessageSquare, color: "text-sky-500", badgeBg: "bg-sky-100 dark:bg-sky-900/30", label: "Chat" },
  session_message: { icon: MessageSquare, color: "text-warning", badgeBg: "bg-warning/15", label: "Message" },
};

function timeAgo(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

function hashStr(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return Math.abs(h);
}

function stripHtml(html: string): string {
  return html.replace(/<[^>]*>/g, "");
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Make a session key human-readable when no title is available. */
function cleanSessionTitle(hit: SearchHit): string {
  // Prefer session_title from the index
  const st = hit._formatted?.session_title ?? hit.session_title;
  if (st?.trim()) return st;

  // Fall back to title if it doesn't look like a raw key
  const title = hit._formatted?.title ?? hit.title;
  if (title && !title.startsWith("agent:")) return title;

  // Parse the session key into something readable
  const key = hit.session_key ?? hit.source_id ?? hit.title;
  const parts = key.split(":");
  if (parts.length >= 3 && parts[0] === "agent") {
    const agentName = parts[1];
    const rest = parts.slice(2).join(":");
    return `${agentName} / ${rest}`;
  }
  return key;
}

/** Extract a short agent name from a session-type hit. */
function hitAgentName(hit: SearchHit): string | undefined {
  const agentId = hit.agent_id ?? parseAgentIdFromKey(hit.session_key ?? hit.source_id ?? "");
  if (!agentId) return undefined;
  // Take the last segment if the id contains colons
  return agentId.split(":").at(-1) ?? agentId;
}

function hitRoute(hit: SearchHit): string {
  switch (hit.type) {
    case "job":
      return `/jobs/${hit.job_id ?? hit.source_id}`;
    case "task":
      return `/jobs/${hit.job_id}`;
    case "agent":
      return `/agents/${hit.agent_id ?? hit.source_id}`;
    case "workspace_file":
      return `/workspaces/${hit.workspace_id}`;
    case "skill":
      return `/skills`;
    case "session":
    case "session_message":
      return `/?session=${encodeURIComponent(hit.session_key ?? hit.source_id)}`;
    default:
      return `/`;
  }
}

/** Resolve the display title for a search hit. */
function hitTitle(hit: SearchHit): string {
  if (hit.type === "session" || hit.type === "session_message") {
    return cleanSessionTitle(hit);
  }
  return hit._formatted?.title ?? hit.title;
}

/** Resolve the body snippet for a search hit. */
function hitBody(hit: SearchHit): string {
  const raw = hit._formatted?.body
    ? stripHtml(hit._formatted.body)
    : (hit.body ?? "");
  return raw.slice(0, 240);
}

// ---------------------------------------------------------------------------
// Search page
// ---------------------------------------------------------------------------

type Scope = "all" | "jobs" | "agents" | "messages" | "sessions" | "files";

const scopeMeta: Record<Scope, { label: string; color: string; meiliType?: string }> = {
  all: { label: "All", color: "bg-foreground text-background" },
  agents: { label: "Agents", color: "bg-purple-100 text-purple-700 dark:bg-purple-900/30 dark:text-purple-400", meiliType: "agent" },
  jobs: { label: "Jobs", color: "bg-info/15 text-info", meiliType: "job" },
  sessions: { label: "Chats", color: "bg-sky-100 text-sky-700 dark:bg-sky-900/30 dark:text-sky-400", meiliType: "session" },
  messages: { label: "Messages", color: "bg-warning/15 text-warning", meiliType: "session_message" },
  files: { label: "Files", color: "bg-rose-100 text-rose-600 dark:bg-rose-900/30 dark:text-rose-400", meiliType: "workspace_file" },
};

export default function SearchPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const { continueSession } = useSession();
  const queryRaw = searchParams.get("q") ?? "";
  const q = queryRaw.trim();
  const scope = (searchParams.get("scope") || "all") as Scope;
  const agentFilter = searchParams.get("agent") ?? "";
  const isSearching = q.length > 0;

  const handleScopeChange = (s: Scope) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      if (s === "all") next.delete("scope"); else next.set("scope", s);
      return next;
    }, { replace: true });
  };

  const handleAgentFilterChange = (id: string) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      if (id) next.set("agent", id); else next.delete("agent");
      return next;
    }, { replace: true });
  };

  /** Navigate to a search hit -- sessions use continueSession for proper chat loading. */
  const handleHitClick = useCallback((hit: SearchHit) => {
    if (hit.type === "session" || hit.type === "session_message") {
      const sessionKey = hit.session_key ?? hit.source_id;
      void continueSession(sessionKey);
      navigate(`/chat/${sessionKey.replaceAll(":", "/")}`);
    } else {
      navigate(hitRoute(hit));
    }
  }, [continueSession, navigate]);

  // Recent data for placeholder state
  const agents = useAgentList();
  const { jobs } = useJobList({ limit: 50 });
  const { messages } = useOperatorInbox({ limit: 20, includeRead: true, onlyInputNeeded: false, toOperatorOnly: false, poll: false });

  // Live Meili search -- pass type filter from scope, agent filter for chats
  const meiliType = scope !== "all" ? scopeMeta[scope]?.meiliType : undefined;
  const meiliFilter = agentFilter && (scope === "sessions" || scope === "messages") ? `agent_id = "${agentFilter}"` : undefined;
  const { results: searchResults, loading: searchLoading } = useSearch({ query: q, type: meiliType, filter: meiliFilter, limit: 40 });

  // Split search hits by type
  const agentHits = useMemo(() =>
    searchResults?.hits.filter((h) => h.type === "agent") ?? [],
    [searchResults],
  );
  const otherHits = useMemo(() =>
    searchResults?.hits.filter((h) => h.type !== "agent") ?? [],
    [searchResults],
  );

  // Placeholder scope visibility
  const showAgents = scope === "all" || scope === "agents";
  const showJobs = scope === "all" || scope === "jobs";
  const showMessages = scope === "all" || scope === "messages";
  const showSessions = scope === "all" || scope === "sessions";

  // Recent sessions via gateway RPC (with titles)
  const { sessions: allSessions, loading: sessionsLoading } = useRecentSessions(agents, agents[0]?.id ?? "", true);

  // Placeholder slices
  const recentAgents = useMemo(() => showAgents ? agents.slice(0, 4) : [], [agents, showAgents]);
  const recentJobs = useMemo(() => showJobs ? jobs.slice(0, 5) : [], [jobs, showJobs]);
  const messagesLimit = scope === "messages" ? 10 : 5;
  const recentMessages = useMemo(() => showMessages ? messages.slice(0, messagesLimit) : [], [messages, showMessages, messagesLimit]);
  const sessionsLimit = scope === "sessions" ? 10 : 5;
  const filteredSessions = useMemo(() => {
    if (!showSessions) return [];
    const filtered = agentFilter ? allSessions.filter((s) => s.agentId === agentFilter) : allSessions;
    return filtered.slice(0, sessionsLimit);
  }, [allSessions, showSessions, sessionsLimit, agentFilter]);
  const recentSessions = filteredSessions;

  // Stats
  const activeJobs = jobs.filter((j) => j.status === "active").length;
  const unreadMessages = messages.filter((m) => !m.readBy.includes("operator")).length;

  // -------------------------------------------------------------------------
  // Render: active search results
  // -------------------------------------------------------------------------

  if (isSearching) {
    return (
      <PageShell>
        <div className="space-y-6">

          {/* Loading indicator */}
          {searchLoading && (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
              Searching...
            </div>
          )}

          {/* Agent hits -- horizontal cards */}
          {agentHits.length > 0 && (
            <section>
              <div className="flex items-center gap-2 mb-3">
                <div className="w-5 h-5 rounded bg-purple-100 dark:bg-purple-900/30 flex items-center justify-center">
                  <Bot className="w-3 h-3 text-purple-600 dark:text-purple-400" />
                </div>
                <h2 className="text-sm font-semibold text-foreground">Agents</h2>
                <span className="text-[11px] px-1.5 py-0.5 rounded-full bg-muted text-muted-foreground font-medium">{agentHits.length}</span>
              </div>
              <div className="flex gap-3 overflow-x-auto pb-1">
                {agentHits.map((hit, i) => {
                  const name = hit.title || hit.source_id;
                  const c = AGENT_COLOURS[i % AGENT_COLOURS.length];
                  return (
                    <button
                      key={hit.id}
                      onClick={() => handleHitClick(hit)}
                      className={`bg-card rounded-xl border border-border border-t-2 ${c.border} p-4 text-left hover:bg-accent transition-colors min-w-[140px] shrink-0`}
                    >
                      <div className={`w-10 h-10 rounded-full ${c.bg} ${c.text} flex items-center justify-center text-sm font-bold mb-2`}>
                        {name[0]?.toUpperCase()}
                      </div>
                      <div className="text-sm font-medium text-card-foreground truncate">{name}</div>
                      <div className="text-xs text-muted-foreground truncate">{hit.body?.split("\n")[0] ?? ""}</div>
                    </button>
                  );
                })}
              </div>
            </section>
          )}

          {/* No results */}
          {!searchLoading && searchResults && agentHits.length === 0 && otherHits.length === 0 && (
            <div className="text-center py-12">
              <Search className="w-10 h-10 text-muted-foreground/30 mx-auto mb-3" />
              <p className="text-sm text-muted-foreground">No results for &ldquo;{queryRaw}&rdquo;</p>
              <p className="text-xs text-muted-foreground/60 mt-1">Try a different search term.</p>
            </div>
          )}

          {/* Mixed results list */}
          {otherHits.length > 0 && (
            <section>
              <div className="flex items-center gap-2 mb-3">
                <div className="w-5 h-5 rounded bg-muted flex items-center justify-center">
                  <Search className="w-3 h-3 text-muted-foreground" />
                </div>
                <h2 className="text-sm font-semibold text-foreground">Results</h2>
                <span className="text-[11px] px-1.5 py-0.5 rounded-full bg-muted text-muted-foreground font-medium">
                  {searchResults?.estimatedTotalHits ?? otherHits.length}
                </span>
                {searchResults && (
                  <span className="text-[11px] text-muted-foreground/50 ml-auto">{searchResults.processingTimeMs}ms</span>
                )}
              </div>
              <div className="bg-card rounded-xl border border-border divide-y divide-border overflow-hidden">
                {otherHits.map((hit) => {
                  const meta = HIT_TYPE_META[hit.type] ?? HIT_TYPE_META.job;
                  const Icon = meta.icon;
                  const title = hitTitle(hit);
                  const body = hitBody(hit);
                  const ts = hit.updated_at ?? hit.created_at ?? hit.message_created_at;
                  const agentName = (hit.type === "session" || hit.type === "session_message") ? hitAgentName(hit) : undefined;
                  const isMessage = hit.type === "session_message";

                  return (
                    <button
                      key={hit.id}
                      onClick={() => handleHitClick(hit)}
                      className="w-full flex items-start gap-3 px-4 py-3 text-left hover:bg-accent transition-colors"
                    >
                      <div className={`w-7 h-7 rounded-lg ${meta.badgeBg} flex items-center justify-center shrink-0 mt-0.5`}>
                        <Icon className={`w-3.5 h-3.5 ${meta.color}`} />
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2">
                          <div
                            className="text-sm font-medium text-card-foreground truncate flex-1 [&_mark]:bg-yellow-200 dark:[&_mark]:bg-yellow-800/60 [&_mark]:rounded-sm [&_mark]:px-0.5"
                            dangerouslySetInnerHTML={{ __html: title }}
                          />
                          <span className={`text-[11px] px-2 py-0.5 rounded-full font-medium ${meta.badgeBg} ${meta.color} shrink-0`}>
                            {meta.label}
                          </span>
                        </div>
                        {body && (
                          <div
                            className="text-xs text-muted-foreground line-clamp-2 mt-0.5 [&_mark]:bg-yellow-200 dark:[&_mark]:bg-yellow-800/60 [&_mark]:rounded-sm [&_mark]:px-0.5"
                            dangerouslySetInnerHTML={{ __html: body }}
                          />
                        )}
                        <div className="flex items-center gap-2 mt-1">
                          {isMessage && hit.message_role && (
                            <span className="text-[11px] px-1.5 py-0.5 rounded bg-muted text-muted-foreground font-medium">
                              {hit.message_role}
                            </span>
                          )}
                          {agentName && (
                            <span className="text-[11px] text-muted-foreground/60">{agentName}</span>
                          )}
                          {ts && (
                            <span className="text-[11px] text-muted-foreground/60 flex items-center gap-1">
                              <Clock className="w-2.5 h-2.5" />
                              {timeAgo(ts)}
                            </span>
                          )}
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            </section>
          )}
        </div>
      </PageShell>
    );
  }

  // -------------------------------------------------------------------------
  // Render: placeholder (no search query)
  // -------------------------------------------------------------------------

  return (
    <PageShell>
      <div className="space-y-6">
        {/* Summary stat cards */}
        <div className="grid grid-cols-3 gap-3">
          <div className="bg-card rounded-xl border border-border p-4 flex items-center gap-3">
            <div className="w-9 h-9 rounded-lg bg-primary/10 flex items-center justify-center">
              <Users className="w-4 h-4 text-primary" />
            </div>
            <div>
              <div className="text-lg font-bold text-foreground">{agents.length}</div>
              <div className="text-[11px] text-muted-foreground uppercase tracking-wider">Agents</div>
            </div>
          </div>
          <div className="bg-card rounded-xl border border-border p-4 flex items-center gap-3">
            <div className="w-9 h-9 rounded-lg bg-info/10 flex items-center justify-center">
              <Zap className="w-4 h-4 text-info" />
            </div>
            <div>
              <div className="text-lg font-bold text-foreground">{activeJobs}</div>
              <div className="text-[11px] text-muted-foreground uppercase tracking-wider">Active Jobs</div>
            </div>
          </div>
          <div className="bg-card rounded-xl border border-border p-4 flex items-center gap-3">
            <div className="w-9 h-9 rounded-lg bg-warning/10 flex items-center justify-center">
              <MessageSquare className="w-4 h-4 text-warning" />
            </div>
            <div>
              <div className="text-lg font-bold text-foreground">{unreadMessages}</div>
              <div className="text-[11px] text-muted-foreground uppercase tracking-wider">Unread</div>
            </div>
          </div>
        </div>

        {/* Agents -- limited to 4 */}
        {recentAgents.length > 0 && (
          <section>
            <div className="flex items-center gap-2 mb-3">
              <div className="w-5 h-5 rounded bg-purple-100 dark:bg-purple-900/30 flex items-center justify-center">
                <Bot className="w-3 h-3 text-purple-600 dark:text-purple-400" />
              </div>
              <h2 className="text-sm font-semibold text-foreground">Agents</h2>
              <span className="text-[11px] px-1.5 py-0.5 rounded-full bg-muted text-muted-foreground font-medium">{agents.length}</span>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              {recentAgents.map((agent, i) => {
                const name = agent.name ?? agent.id;
                const c = AGENT_COLOURS[i % AGENT_COLOURS.length];
                return (
                  <button
                    key={agent.id}
                    onClick={() => navigate(`/agents/${agent.id}`)}
                    className={`bg-card rounded-xl border border-border border-t-2 ${c.border} p-4 text-left hover:bg-accent transition-colors`}
                  >
                    <div className={`w-10 h-10 rounded-full ${c.bg} ${c.text} flex items-center justify-center text-sm font-bold mb-2`}>
                      {name[0]?.toUpperCase()}
                    </div>
                    <div className="text-sm font-medium text-card-foreground truncate">{name}</div>
                    <div className="text-xs text-muted-foreground truncate">{agent.model ?? agent.id}</div>
                  </button>
                );
              })}
            </div>
          </section>
        )}

        {/* Two columns: Recent Jobs + Recent Messages */}
        {(recentJobs.length > 0 || recentMessages.length > 0) && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          {/* Recent Jobs */}
          {recentJobs.length > 0 && (
            <section>
              <div className="flex items-center gap-2 mb-3">
                <div className="w-5 h-5 rounded bg-info/10 flex items-center justify-center">
                  <Briefcase className="w-3 h-3 text-info" />
                </div>
                <h2 className="text-sm font-semibold text-foreground">Recent Jobs</h2>
              </div>
              <div className="bg-card rounded-xl border border-border divide-y divide-border overflow-hidden">
                {recentJobs.map((job) => (
                  <button
                    key={job.id}
                    onClick={() => navigate(`/jobs/${job.id}`)}
                    className="w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-accent transition-colors"
                  >
                    <div className={`w-2 h-2 rounded-full shrink-0 ${
                      job.status === "active" ? "bg-info" : job.status === "completed" ? "bg-success" : "bg-muted-foreground/30"
                    }`} />
                    <div className="flex-1 min-w-0">
                      <div className="text-sm font-medium text-card-foreground truncate">{job.title}</div>
                      {job.shortDescription && (
                        <div className="text-xs text-muted-foreground truncate">{job.shortDescription}</div>
                      )}
                    </div>
                    <span className={`text-[11px] px-2 py-0.5 rounded-full font-medium shrink-0 ${
                      job.status === "active"
                        ? "bg-info/10 text-info"
                        : job.status === "completed"
                        ? "bg-success/10 text-success"
                        : "bg-muted text-muted-foreground"
                    }`}>
                      {job.status}
                    </span>
                  </button>
                ))}
              </div>
            </section>
          )}

          {/* Recent Messages */}
          {recentMessages.length > 0 && (
            <section className={scope === "messages" ? "md:col-span-2" : ""}>
              <div className="flex items-center gap-2 mb-3">
                <div className="w-5 h-5 rounded bg-warning/10 flex items-center justify-center">
                  <MessageSquare className="w-3 h-3 text-warning" />
                </div>
                <h2 className="text-sm font-semibold text-foreground">Recent Messages</h2>
              </div>
              {scope === "messages" ? (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  {[0, 1].map((col) => (
                    <div key={col} className="bg-card rounded-xl border border-border divide-y divide-border overflow-hidden">
                      {recentMessages.slice(col * 5, col * 5 + 5).map((msg) => {
                        const agentName = msg.fromAgentId.split(":").at(-1) ?? "?";
                        const avatarColor = MSG_COLOURS[hashStr(msg.fromAgentId) % MSG_COLOURS.length];
                        const isUnread = !msg.readBy.includes("operator");
                        return (
                          <button
                            key={msg.id}
                            onClick={() => navigate(`/jobs/${msg.jobId}`)}
                            className={`w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-accent transition-colors ${isUnread ? "bg-accent/40" : ""}`}
                          >
                            <div className={`w-7 h-7 rounded-full ${avatarColor} flex items-center justify-center text-[11px] font-bold shrink-0`}>
                              {agentName[0]?.toUpperCase()}
                            </div>
                            <div className="flex-1 min-w-0">
                              <div className="flex items-center gap-2">
                                <span className="text-sm text-card-foreground truncate">{msg.subject ?? msg.body.slice(0, 80)}</span>
                                {isUnread && <span className="w-1.5 h-1.5 rounded-full bg-primary shrink-0" />}
                              </div>
                              <div className="text-xs text-muted-foreground">
                                {agentName} &middot; {timeAgo(msg.sentAt)}
                              </div>
                            </div>
                            {msg.inputNeeded && isUnread && (
                              <span className="text-[11px] px-2 py-0.5 rounded-full font-medium bg-warning/15 text-warning shrink-0">
                                needs input
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  ))}
                </div>
              ) : (
                <div className="bg-card rounded-xl border border-border divide-y divide-border overflow-hidden">
                  {recentMessages.map((msg) => {
                    const agentName = msg.fromAgentId.split(":").at(-1) ?? "?";
                    const avatarColor = MSG_COLOURS[hashStr(msg.fromAgentId) % MSG_COLOURS.length];
                    const isUnread = !msg.readBy.includes("operator");
                    return (
                      <button
                        key={msg.id}
                        onClick={() => navigate(`/jobs/${msg.jobId}`)}
                        className={`w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-accent transition-colors ${isUnread ? "bg-accent/40" : ""}`}
                      >
                        <div className={`w-7 h-7 rounded-full ${avatarColor} flex items-center justify-center text-[11px] font-bold shrink-0`}>
                          {agentName[0]?.toUpperCase()}
                        </div>
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="text-sm text-card-foreground truncate">{msg.subject ?? msg.body.slice(0, 80)}</span>
                            {isUnread && <span className="w-1.5 h-1.5 rounded-full bg-primary shrink-0" />}
                          </div>
                          <div className="text-xs text-muted-foreground">
                            {agentName} &middot; {timeAgo(msg.sentAt)}
                          </div>
                        </div>
                        {msg.inputNeeded && isUnread && (
                          <span className="text-[11px] px-2 py-0.5 rounded-full font-medium bg-warning/15 text-warning shrink-0">
                            needs input
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
            </section>
          )}
        </div>
        )}

        {/* Recent Chats */}
        {(recentSessions.length > 0 || (sessionsLoading && showSessions)) && (
          <section>
            <div className="flex items-center gap-2 mb-3">
              <div className="w-5 h-5 rounded bg-sky-100 dark:bg-sky-900/30 flex items-center justify-center">
                <MessageSquare className="w-3 h-3 text-sky-500" />
              </div>
              <h2 className="text-sm font-semibold text-foreground">Recent Chats</h2>
            </div>
            {sessionsLoading ? (
              scope === "sessions" ? (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  {[0, 1].map((col) => (
                    <div key={col} className="bg-card rounded-xl border border-border divide-y divide-border overflow-hidden">
                      {Array.from({ length: 5 }).map((_, i) => (
                        <div key={i} className="flex items-center gap-3 px-4 py-3">
                          <Skeleton className="w-7 h-7 rounded-lg shrink-0" />
                          <div className="flex-1 min-w-0 space-y-1.5">
                            <Skeleton className="h-3.5 w-3/4" />
                            <Skeleton className="h-3 w-1/3" />
                          </div>
                          <Skeleton className="h-3 w-10 shrink-0" />
                        </div>
                      ))}
                    </div>
                  ))}
                </div>
              ) : (
                <div className="bg-card rounded-xl border border-border divide-y divide-border overflow-hidden">
                  {Array.from({ length: 5 }).map((_, i) => (
                    <div key={i} className="flex items-center gap-3 px-4 py-3">
                      <Skeleton className="w-7 h-7 rounded-lg shrink-0" />
                      <div className="flex-1 min-w-0 space-y-1.5">
                        <Skeleton className="h-3.5 w-3/4" />
                        <Skeleton className="h-3 w-1/3" />
                      </div>
                      <Skeleton className="h-3 w-10 shrink-0" />
                    </div>
                  ))}
                </div>
              )
            ) : scope === "sessions" ? (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {[0, 1].map((col) => (
                  <div key={col} className="bg-card rounded-xl border border-border divide-y divide-border overflow-hidden">
                    {recentSessions.slice(col * 5, col * 5 + 5).map((s) => {
                      const title = sessionTitle(s) || s.key;
                      const age = s.updatedAt ? formatAge(Date.now() - s.updatedAt) : "";
                      const sessionKey = s.key;
                      return (
                        <button
                          key={sessionKey}
                          onClick={() => { void continueSession(sessionKey); navigate(`/chat/${sessionKey.replaceAll(":", "/")}`); }}
                          className="w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-accent transition-colors"
                        >
                          <div className="w-7 h-7 rounded-lg bg-sky-100 dark:bg-sky-900/30 flex items-center justify-center shrink-0">
                            <MessageSquare className="w-3.5 h-3.5 text-sky-500" />
                          </div>
                          <div className="flex-1 min-w-0">
                            <div className="text-sm font-medium text-card-foreground truncate">{title}</div>
                            {s.agentId && (
                              <div className="text-xs text-muted-foreground">{s.agentId.split(":").at(-1)}</div>
                            )}
                          </div>
                          {age && (
                            <span className="text-[11px] text-muted-foreground shrink-0">{age}</span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                ))}
              </div>
            ) : (
              <div className="bg-card rounded-xl border border-border divide-y divide-border overflow-hidden">
                {recentSessions.map((s) => {
                  const title = sessionTitle(s) || s.key;
                  const age = s.updatedAt ? formatAge(Date.now() - s.updatedAt) : "";
                  const sessionKey = s.key;
                  return (
                    <button
                      key={sessionKey}
                      onClick={() => { void continueSession(sessionKey); navigate(`/chat/${sessionKey.replaceAll(":", "/")}`); }}
                      className="w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-accent transition-colors"
                    >
                      <div className="w-7 h-7 rounded-lg bg-sky-100 dark:bg-sky-900/30 flex items-center justify-center shrink-0">
                        <MessageSquare className="w-3.5 h-3.5 text-sky-500" />
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className="text-sm font-medium text-card-foreground truncate">{title}</div>
                        {s.agentId && (
                          <div className="text-xs text-muted-foreground">{s.agentId.split(":").at(-1)}</div>
                        )}
                      </div>
                      {age && (
                        <span className="text-[11px] text-muted-foreground shrink-0">{age}</span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </section>
        )}
      </div>
    </PageShell>
  );
}
