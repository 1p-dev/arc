import { Search, ChevronDown } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { useState, useRef, useEffect, useMemo, useCallback, useContext } from "react";

import { useParams, useNavigate, useSearchParams } from "react-router-dom";
import ChatArtifactWorkspace from "@/components/chat-artifacts/ChatArtifactWorkspace";
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover";
import { useAgentsMonitor } from "@/monitors/hooks";
import { useSession, parseAgentIdFromKey } from "@/contexts/SessionContext";
import { GatewayContext } from "@/gateway/store";
import type { AgentEntry } from "@/monitors/agents";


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
  const { activeSession, chatNonce, continueSession, clearSession, resetChat } = useSession();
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
          centerOnEmpty={!chatPath}
          welcomeMessage={
            <div className="w-full max-w-[795px] mx-auto px-3 pb-4 text-center">
              <h2 className="text-xl font-medium text-foreground">What can I help you with?</h2>
            </div>
          }
          centerFooter={
            selected ? (
              <div className="w-full max-w-[795px] mx-auto px-3 flex justify-end">
                <button
                  onClick={() => navigate(`/search?scope=sessions&agent=${encodeURIComponent(selected.id)}`)}
                  className="text-xs text-muted-foreground hover:text-foreground transition-colors"
                >
                  Chat history &rarr;
                </button>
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
