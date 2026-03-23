import { Search, ChevronDown, Pin } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { useState, useRef, useEffect, useMemo, useCallback, useContext } from "react";

import { useParams, useNavigate, useSearchParams } from "react-router-dom";
import { ThreadPrimitive } from "@assistant-ui/react";
import ChatArtifactWorkspace from "@/components/chat-artifacts/ChatArtifactWorkspace";
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover";
import { useAgentList, useAgentsMonitor, useAgentSessions } from "@/monitors/hooks";
import { useSession, parseAgentIdFromKey } from "@/contexts/SessionContext";
import { GatewayContext } from "@/gateway/store";
import type { AgentEntry } from "@/monitors/agents";
import { SessionRow, sessionTitle } from "@/components/SessionRow";

import VoiceOrb from "@/components/voice/VoiceOrb";

const ONBOARDED_KEY = "aa:onboarded";

function useOnboarded() {
  const gw = useContext(GatewayContext);
  const [onboarded, setOnboarded] = useState<boolean | null>(null);

  useEffect(() => {
    gw.request("onboarding.status", {}).then((res) => {
      const serverOnboarded = !!(res.ok && (res.payload as any)?.onboarded);
      setOnboarded(serverOnboarded);
      if (serverOnboarded) {
        localStorage.setItem(ONBOARDED_KEY, "1");
      } else {
        localStorage.removeItem(ONBOARDED_KEY);
      }
    }).catch(() => {
      // Fallback to localStorage if RPC fails
      setOnboarded(localStorage.getItem(ONBOARDED_KEY) === "1");
    });
  }, [gw]);

  const markOnboarded = useCallback(() => {
    localStorage.setItem(ONBOARDED_KEY, "1");
    setOnboarded(true);
  }, []);

  return { onboarded, markOnboarded };
}


const AGENT_COLOURS = [
  "bg-sky-100 text-sky-700", "bg-teal-100 text-teal-700",
  "bg-purple-100 text-purple-700", "bg-amber-100 text-amber-700",
  "bg-rose-100 text-rose-700", "bg-emerald-100 text-emerald-700",
  "bg-indigo-100 text-indigo-700", "bg-orange-100 text-orange-700",
];

function agentColor(index: number): string {
  return AGENT_COLOURS[index % AGENT_COLOURS.length];
}

function agentDisplayName(agent: AgentEntry): string {
  return agent.name || agent.id;
}

function agentSubtitle(agent: AgentEntry): string {
  if (agent.isDefault) return "Default";
  if (agent.profile?.domain) return agent.profile.domain;
  if (agent.heartbeat?.model) return agent.heartbeat.model;
  return agent.id;
}

const suggestions = [
  { title: "Intake Processing", description: "Run the daily email intake" },
  { title: "Budget Review", description: "Check this month's expenses" },
  { title: "Calendar Review", description: "Show me what's up and coming in my calendar" },
];




// ---------------------------------------------------------------------------
// Recent chats (middle column)
// ---------------------------------------------------------------------------

function RecentChats({
  agentId,
  agentName,
  onOpenSession,
}: {
  agentId: string;
  agentName: string;
  onOpenSession: (key: string, title?: string) => void;
}) {
  const gw = useContext(GatewayContext);
  const { sessions, loading, refetch } = useAgentSessions(agentId);
  const isMobile = typeof window !== "undefined" && window.innerWidth < 768;
  const recent = sessions.slice(0, isMobile ? 2 : 4);

  const togglePin = useCallback((key: string, title: string, isPinned: boolean) => {
    const method = isPinned ? "session_index.unpin" : "session_index.pin";
    const params = isPinned ? { sessionKey: key } : { sessionKey: key, label: title };
    void gw.request(method, params).then(() => refetch());
  }, [gw, refetch]);

  if (!loading && recent.length === 0) return null;

  return (
    <div className="w-full mt-3">
      <div className="text-xs font-medium text-muted-foreground mb-2">Recent chats with {agentName}</div>
      {loading ? (
        <div className="bg-card rounded-xl border border-border divide-y divide-border">
          {Array.from({ length: isMobile ? 2 : 4 }).map((_, i) => (
            <div key={i} className="px-4 py-3 space-y-1.5">
              <Skeleton className="h-3.5 w-3/4" />
              <Skeleton className="h-3 w-full" />
            </div>
          ))}
        </div>
      ) : (
        <div className="bg-card rounded-xl border border-border divide-y divide-border">
          {recent.map((s) => {
            const title = sessionTitle(s);
            return (
              <div key={s.key} className="group relative">
                <SessionRow
                  session={s}
                  onClick={() => onOpenSession(s.key, title)}
                  compact
                />
                <span
                  role="button"
                  tabIndex={0}
                  onClick={(e) => { e.stopPropagation(); togglePin(s.key, title, !!s.isPinned); }}
                  className={`absolute right-3 top-1/2 -translate-y-1/2 p-1 rounded hover:bg-accent transition-opacity ${
                    s.isPinned ? "opacity-100 text-primary" : "opacity-0 group-hover:opacity-100 text-muted-foreground hover:text-foreground"
                  }`}
                  title={s.isPinned ? "Unpin" : "Pin"}
                >
                  <Pin className={`w-3 h-3 ${s.isPinned ? "fill-current" : ""}`} />
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}




// ---------------------------------------------------------------------------
// Agent selector (composer extra)
// ---------------------------------------------------------------------------

function AgentSelector({
  agents,
  selectedIndex,
  onSelect,
}: {
  agents: AgentEntry[];
  selectedIndex: number;
  onSelect: (index: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  const selected = agents[selectedIndex];
  const color = agentColor(selectedIndex);
  const name = selected ? agentDisplayName(selected) : "?";

  const filtered = useMemo(() => {
    const q = search.toLowerCase();
    return agents
      .map((a, i) => ({ agent: a, index: i }))
      .filter(
        ({ agent }) =>
          agentDisplayName(agent).toLowerCase().includes(q) ||
          agentSubtitle(agent).toLowerCase().includes(q) ||
          (agent.profile?.strengths ?? "").toLowerCase().includes(q) ||
          false,
      );
  }, [agents, search]);

  useEffect(() => {
    if (open) {
      // Don't auto-focus search on mobile -- it opens the keyboard
      if (window.innerWidth >= 768) {
        setTimeout(() => inputRef.current?.focus(), 50);
      }
    } else {
      setSearch("");
    }
  }, [open]);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button className="flex items-center gap-1.5 shrink-0 group" title={`Talking to ${name}`}>
          {selected?.identity?.avatarUrl ? (
            <img src={selected.identity.avatarUrl} alt={name} className="w-8 h-8 rounded-full object-cover" />
          ) : (
            <div className={`w-8 h-8 rounded-full ${color} flex items-center justify-center text-[11px] font-bold`}>
              {selected?.identity?.emoji || name[0]}
            </div>
          )}
          <ChevronDown className="w-3 h-3 text-muted-foreground group-hover:text-foreground transition-colors" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" side="top" className="w-72 p-0">
        <div className="p-2 border-b border-border">
          <div className="relative">
            <Search className="absolute left-2 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-muted-foreground" />
            <input
              ref={inputRef}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search agents..."
              className="w-full bg-muted rounded-md pl-7 pr-3 py-1.5 text-sm text-foreground placeholder:text-muted-foreground outline-none focus:ring-1 focus:ring-ring"
            />
          </div>
        </div>
        <div className="py-1 max-h-72 overflow-y-auto">
          {filtered.map(({ agent, index }) => {
            const aName = agentDisplayName(agent);
            const isSelected = index === selectedIndex;
            const profile = agent.profile;
            return (
              <button
                key={agent.id}
                onClick={() => { onSelect(index); setOpen(false); }}
                className={`w-full flex items-start gap-2.5 px-3 py-2 text-left hover:bg-accent transition-colors ${
                  isSelected ? "bg-accent" : ""
                }`}
              >
                {agent.identity?.avatarUrl ? (
                  <img src={agent.identity.avatarUrl} alt={aName} className="w-7 h-7 rounded-full object-cover shrink-0 mt-0.5" />
                ) : (
                  <div className={`w-7 h-7 rounded-full ${agentColor(index)} flex items-center justify-center text-[11px] font-bold shrink-0 mt-0.5`}>
                    {agent.identity?.emoji || aName[0]}
                  </div>
                )}
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="text-sm font-medium text-foreground">{aName}</span>
                    {isSelected && (
                      <span className="w-1.5 h-1.5 rounded-full bg-primary shrink-0" />
                    )}
                  </div>
                  {profile ? (
                    <>
                      <div className="text-[11px] text-muted-foreground line-clamp-1 mt-0.5">{profile.strengths}</div>
                    </>
                  ) : (
                    <div className="text-[11px] text-muted-foreground">{agentSubtitle(agent)}</div>
                  )}
                </div>
              </button>
            );
          })}
          {filtered.length === 0 && (
            <div className="px-3 py-4 text-xs text-muted-foreground text-center">No agents found</div>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}


// ---------------------------------------------------------------------------
// Dashboard
// ---------------------------------------------------------------------------

export default function Dashboard() {
  const { data: agentsData, loading: agentsLoading } = useAgentsMonitor();
  const agents = agentsData?.agents ?? [];
  const [selectedIndex, setSelectedIndex] = useState(0);
  const navigate = useNavigate();
  const { "*": chatPath } = useParams();
  const [searchParams] = useSearchParams();
  const scrollToMsg = searchParams.get("msg");
  const scrollToMessageIndex = scrollToMsg != null ? parseInt(scrollToMsg, 10) : null;
  const { activeSession, chatNonce, continueSession, clearSession, resetChat, setChatTitle, newSession } = useSession();
  const gw = useContext(GatewayContext);
  const { onboarded, markOnboarded } = useOnboarded();

  // Deferred voice session loading -- we store the key here and load it
  // when voice ends so the runtime key doesn't change mid-call.
  const pendingVoiceSessionRef = useRef<string | null>(null);

  // Convert between session keys (colon-separated) and URL paths (slash-separated)
  // e.g. "agent:triage:aa:abc-123" <-> "agent/triage/aa/abc-123"
  const sessionKeyFromPath = chatPath ? chatPath.replaceAll("/", ":") : null;

  // Mark onboarded once the user sends their first message
  useEffect(() => {
    if (!onboarded && activeSession) {
      markOnboarded();
    }
  }, [onboarded, activeSession, markOnboarded]);

  // Always start with a blank chat unless arriving via /chat/... deep link
  useEffect(() => {
    if (!sessionKeyFromPath) clearSession();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Pick up session key from /chat/... URL and load it
  const sessionConsumedRef = useRef<string | null>(null);

  useEffect(() => {
    if (!sessionKeyFromPath || agents.length === 0) return;
    if (sessionConsumedRef.current === sessionKeyFromPath) return;
    sessionConsumedRef.current = sessionKeyFromPath;

    // Auto-select the agent that matches the session key
    const agentId = parseAgentIdFromKey(sessionKeyFromPath);
    if (agentId) {
      const idx = agents.findIndex((a) => a.id === agentId);
      if (idx >= 0) setSelectedIndex(idx);
    }

    void continueSession(sessionKeyFromPath);
  }, [sessionKeyFromPath, agents, continueSession]);


  // Helper: open a session and update the URL
  const openSession = useCallback((key: string, title?: string) => {
    void continueSession(key);
    setChatTitle(title ?? null);
    navigate(`/chat/${key.replaceAll(":", "/")}`, { replace: true });
  }, [continueSession, navigate, setChatTitle]);

  // Helper: reset chat and clear session from URL
  const handleResetChat = useCallback(() => {
    resetChat();
    navigate("/", { replace: true });
  }, [resetChat, navigate]);

  // Sync dropdown when activeSession changes (e.g. loading a former session)
  useEffect(() => {
    if (!activeSession?.agentId || agents.length === 0) return;
    const idx = agents.findIndex((a) => a.id === activeSession.agentId);
    if (idx >= 0 && idx !== selectedIndex) setSelectedIndex(idx);
  }, [activeSession?.agentId, agents]);

  // Keep index in bounds when the agent list changes
  const safeIndex = agents.length === 0 ? -1 : Math.min(selectedIndex, agents.length - 1);
  const selected = safeIndex >= 0 ? agents[safeIndex] : undefined;
  const name = selected ? agentDisplayName(selected) : "Agent";

  // Build the runtime key -- changes when agent or session changes so the runtime remounts.
  // Include chatNonce so that resetChat() without an active session still remounts.
  const runtimeKey = activeSession?.key ?? `${selected?.id ?? "none"}:${chatNonce}`;

  // When a session is active, derive the agent from the session key (not the dropdown)
  const effectiveAgentId = activeSession?.agentId ?? selected?.id ?? "none";

  // When user switches agents manually, clear any loaded session
  const handleAgentSelect = (index: number) => {
    setSelectedIndex(index);
    if (activeSession) {
      clearSession();
      navigate("/", { replace: true });
    }
  };

  return (
    <div className="absolute inset-0 flex flex-col">
      {selected ? (
        <ChatArtifactWorkspace
          key={runtimeKey}
          agentName={effectiveAgentId}
          sessionKey={activeSession?.key}
          initialMessages={activeSession?.messages}
          scrollToMessageIndex={scrollToMessageIndex}
          onNewChat={handleResetChat}
          onVoiceSessionCreated={(key) => {
            // Defer continueSession until voice ends -- calling it now would
            // change runtimeKey, remounting ChatArtifactWorkspace and killing
            // the VoiceOrb mid-connection.
            pendingVoiceSessionRef.current = key;
          }}
          onVoiceEnd={() => {
            const key = pendingVoiceSessionRef.current;
            pendingVoiceSessionRef.current = null;
            if (key && !activeSession) void continueSession(key);
          }}
          welcomeMessage={
            onboarded === false ? (
              <div className="flex flex-col items-center justify-center w-full max-w-md mx-auto min-h-full">
                <ThreadPrimitive.Suggestion
                  prompt="hello!"
                  send
                  className="bg-card border border-border rounded-2xl px-8 py-6 hover:bg-accent transition-colors cursor-pointer text-center"
                >
                  <div className="text-lg font-semibold text-foreground">Say Hello!</div>
                </ThreadPrimitive.Suggestion>
              </div>
            ) : onboarded === true ? (
              <div className="flex flex-col h-full px-6 pb-4 pt-2 overflow-hidden">
                <div className="flex flex-col items-stretch gap-3 w-full max-w-xl mx-auto mt-auto">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 w-full">
                    {suggestions.map((s) => (
                      <ThreadPrimitive.Suggestion
                        key={s.title}
                        prompt={s.description}
                        send
                        className="text-left bg-card border border-border rounded-2xl px-5 py-3 hover:bg-accent transition-colors"
                      >
                        <div className="text-sm font-semibold text-foreground">{s.title}</div>
                        <div className="text-xs text-muted-foreground mt-1">{s.description}</div>
                      </ThreadPrimitive.Suggestion>
                    ))}
                  </div>

                  {selected && (
                    <>
                      <RecentChats
                        agentId={selected.id}
                        agentName={name}
                        onOpenSession={openSession}
                      />
                      <button
                        onClick={() => navigate(`/search?scope=sessions&agent=${encodeURIComponent(selected.id)}`)}
                        className="text-xs text-muted-foreground hover:text-foreground transition-colors mt-1"
                      >
                        All {name} chats &rarr;
                      </button>
                    </>
                  )}
                </div>
              </div>
            ) : null
          }
          composerExtra={
            <AgentSelector agents={agents} selectedIndex={safeIndex} onSelect={handleAgentSelect} />
          }
          placeholder={`Ask ${name} something...`}
        />
      ) : agentsLoading ? (
        <div className="flex flex-col items-center justify-center flex-1 gap-3">
          <Skeleton className="h-8 w-48" />
          <Skeleton className="h-4 w-32" />
        </div>
      ) : (
        <div className="flex items-center justify-center flex-1 text-sm text-muted-foreground">
          No agents available
        </div>
      )}
    </div>
  );
}
