import { Search, ChevronDown, Plus, Pencil, Check, X, Pin } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { useState, useRef, useEffect, useMemo, useCallback, useContext } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";

import { useParams, useNavigate, useSearchParams } from "react-router-dom";
import { ThreadPrimitive } from "@assistant-ui/react";
import ChatArtifactWorkspace from "@/components/chat-artifacts/ChatArtifactWorkspace";
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover";
import { useAgentList, useAgentSessions, useRecentSessions, usePinnedSessions, renameSession } from "@/monitors/hooks";
import { useSearch } from "@/gateway/jobsApi";
import { useSession, parseAgentIdFromKey } from "@/contexts/SessionContext";
import { GatewayContext } from "@/gateway/store";
import type { AgentEntry } from "@/monitors/agents";
import { SessionRow, sessionTitle, formatAge } from "@/components/SessionRow";
import type { TaggedSessionRow } from "@/monitors/hooks";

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
// Inline rename input
// ---------------------------------------------------------------------------

function InlineRename({
  initialValue,
  onSave,
  onCancel,
}: {
  initialValue: string;
  onSave: (value: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initialValue);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") {
      e.preventDefault();
      if (value.trim()) onSave(value.trim());
    } else if (e.key === "Escape") {
      onCancel();
    }
  };

  return (
    <div className="flex items-center gap-1 flex-1 min-w-0">
      <input
        ref={inputRef}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={handleKeyDown}
        onBlur={onCancel}
        className="flex-1 min-w-0 text-sm bg-muted rounded px-1.5 py-0.5 text-foreground outline-none focus:ring-1 focus:ring-ring"
        maxLength={64}
      />
      <button
        onMouseDown={(e) => { e.preventDefault(); if (value.trim()) onSave(value.trim()); }}
        className="text-primary hover:text-primary/80 shrink-0"
      >
        <Check className="w-3.5 h-3.5" />
      </button>
      <button
        onMouseDown={(e) => { e.preventDefault(); onCancel(); }}
        className="text-muted-foreground hover:text-foreground shrink-0"
      >
        <X className="w-3.5 h-3.5" />
      </button>
    </div>
  );
}


/** Replace placeholder titles (e.g. "...") with a readable fallback. */
function displayTitle(raw: string): string {
  return raw === "..." || raw === "\u2026" ? "Unknown Chat" : raw;
}

// ---------------------------------------------------------------------------
// Chat item row with star + edit actions
// ---------------------------------------------------------------------------

function ChatItemRow({
  session,
  isPinned,
  onOpen,
  onPin,
  onUnpin,
  onRename,
}: {
  session: TaggedSessionRow;
  isPinned: boolean;
  onOpen: () => void;
  onPin: (label?: string) => void;
  onUnpin: () => void;
  onRename: (label: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const title = displayTitle(sessionTitle(session));
  const age = session.updatedAt ? formatAge(Date.now() - session.updatedAt) : "";

  if (editing) {
    return (
      <div className="px-4 py-2.5 flex items-center gap-2">
        <InlineRename
          initialValue={session.label || title}
          onSave={(v) => { onRename(v); setEditing(false); }}
          onCancel={() => setEditing(false)}
        />
      </div>
    );
  }

  return (
    <div className="group flex items-center hover:bg-accent/50 transition-colors">
      <button
        onClick={onOpen}
        className="flex-1 min-w-0 text-left px-4 py-2.5 flex items-baseline gap-2"
      >
        <span className="text-xs text-foreground truncate flex-1">{title}</span>
        <span className="shrink-0 w-[4.5rem] h-5 relative">
          <span className="absolute inset-0 flex items-center justify-end text-[11px] text-muted-foreground tabular-nums group-hover:hidden">{age}</span>
          <span className="absolute inset-0 hidden group-hover:flex items-center justify-end gap-0.5">
            <span
              role="button"
              tabIndex={0}
              onClick={(e) => { e.stopPropagation(); e.preventDefault(); setEditing(true); }}
              className="p-1 rounded hover:bg-accent text-muted-foreground hover:text-foreground"
              title="Rename"
            >
              <Pencil className="w-3 h-3" />
            </span>
            <span
              role="button"
              tabIndex={0}
              onClick={(e) => { e.stopPropagation(); e.preventDefault(); isPinned ? onUnpin() : onPin(title); }}
              className={`p-1 rounded hover:bg-accent ${isPinned ? "text-primary" : "text-muted-foreground hover:text-foreground"}`}
              title={isPinned ? "Unpin" : "Pin"}
            >
              <Pin className={`w-3 h-3 ${isPinned ? "fill-current" : ""}`} />
            </span>
          </span>
        </span>
      </button>
    </div>
  );
}


// ---------------------------------------------------------------------------
// Recent chats (middle column)
// ---------------------------------------------------------------------------

function RecentChats({
  agentId,
  agentName,
  onOpenSession,
  pinnedKeys,
  onPin,
  onUnpin,
}: {
  agentId: string;
  agentName: string;
  onOpenSession: (key: string, title?: string) => void;
  pinnedKeys: Set<string>;
  onPin: (key: string, label?: string) => void;
  onUnpin: (key: string) => void;
}) {
  const { sessions, loading } = useAgentSessions(agentId);
  const isMobile = typeof window !== "undefined" && window.innerWidth < 768;
  const recent = sessions.slice(0, isMobile ? 2 : 4);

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
            const pinned = pinnedKeys.has(s.key);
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
                  onClick={(e) => { e.stopPropagation(); pinned ? onUnpin(s.key) : onPin(s.key, title); }}
                  className={`absolute right-3 top-1/2 -translate-y-1/2 p-1 rounded hover:bg-accent transition-opacity ${
                    pinned ? "opacity-100 text-primary" : "opacity-0 group-hover:opacity-100 text-muted-foreground hover:text-foreground"
                  }`}
                  title={pinned ? "Unpin" : "Pin"}
                >
                  <Pin className={`w-3 h-3 ${pinned ? "fill-current" : ""}`} />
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
// Left column -- all chats with search, pin, rename
// ---------------------------------------------------------------------------

function AllChatsColumn({
  agents,
  agentId,
  onOpenSession,
  hasActiveSession,
  onNewChat,
  pinnedKeys,
  onPin,
  onUnpin,
  onRename,
}: {
  agents: AgentEntry[];
  agentId: string;
  onOpenSession: (key: string) => void;
  hasActiveSession: boolean;
  onNewChat: () => void;
  pinnedKeys: Set<string>;
  onPin: (key: string, label?: string) => void;
  onUnpin: (key: string) => void;
  onRename: (key: string, label: string) => void;
}) {
  const [search, setSearch] = useState("");
  const [allAgents, setAllAgents] = useState(() => localStorage.getItem("aa:allAgentsFilter") === "1");
  const scrollRef = useRef<HTMLDivElement>(null);

  const { sessions, loading: recentLoading } = useRecentSessions(agents, agentId, allAgents);

  // Server-side search via Meili when user types a query
  const { results: searchResults, loading: searchLoading } = useSearch({
    query: search,
    type: "session",
    limit: 50,
    debounceMs: 250,
  });

  // Convert search hits to TaggedSessionRow shape for the list
  const searchSessions = useMemo<TaggedSessionRow[]>(() => {
    if (!search || !searchResults) return [];
    return searchResults.hits
      .filter((h) => h.session_key)
      .map((h) => ({
        key: h.session_key!,
        displayName: h.session_title || h.title || h.session_key!,
        derivedTitle: h.session_title || h.title || undefined,
        label: h.session_title || undefined,
        updatedAt: h.updated_at ? new Date(h.updated_at).getTime() : undefined,
        agentId: h.agent_id,
      } as TaggedSessionRow));
  }, [search, searchResults]);

  const filtered = search ? searchSessions : sessions;
  const loading = search ? searchLoading : recentLoading;

  const virtualizer = useVirtualizer({
    count: filtered.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 40,
    overscan: 10,
  });

  return (
    <div className="flex flex-col h-full min-h-0">
      <div className="flex items-center justify-between mb-2">
        <span className="text-xs font-medium text-muted-foreground">Recent Chats</span>
        <label className="flex items-center gap-1.5 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={allAgents}
            onChange={(e) => { const v = e.target.checked; setAllAgents(v); localStorage.setItem("aa:allAgentsFilter", v ? "1" : "0"); }}
            className="w-3 h-3 rounded border-border accent-primary cursor-pointer"
          />
          <span className="text-[11px] text-muted-foreground">All Agents</span>
        </label>
      </div>

      {/* Search + New Chat */}
      <div className="flex items-center gap-2 mb-3">
        <div className="relative flex-1">
          <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-muted-foreground" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search chats..."
            className="w-full bg-muted rounded-lg pl-8 pr-3 py-2 text-sm text-foreground placeholder:text-muted-foreground outline-none focus:ring-1 focus:ring-ring"
          />
        </div>
        {hasActiveSession && (
          <button
            onClick={onNewChat}
            className="shrink-0 flex items-center gap-1.5 bg-primary text-primary-foreground rounded-lg px-3 py-2 text-sm font-medium hover:bg-primary/90 transition-colors"
            title="New chat"
          >
            <Plus className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">New</span>
          </button>
        )}
      </div>

      {/* Chat list container -- virtualized */}
      <div className="flex-1 min-h-0 bg-card rounded-xl border border-border overflow-hidden flex flex-col">
        <div ref={scrollRef} className="flex-1 overflow-y-auto min-h-0">
          {loading ? (
            <div>
              {Array.from({ length: 8 }).map((_, i) => (
                <div key={i} className="flex items-center gap-2 px-4" style={{ height: 40 }}>
                  <Skeleton className="h-3.5 flex-1" />
                  <Skeleton className="h-3 w-12" />
                </div>
              ))}
            </div>
          ) : filtered.length === 0 ? (
            <div className="text-xs text-muted-foreground py-4 text-center">
              {search ? "No matching chats" : "No chats yet"}
            </div>
          ) : (
            <div className="relative" style={{ height: virtualizer.getTotalSize() }}>
              {virtualizer.getVirtualItems().map((vItem) => {
                const s = filtered[vItem.index];
                return (
                  <div
                    key={s.key}
                    className="absolute left-0 right-0 border-b border-border"
                    style={{ top: vItem.start, height: vItem.size }}
                  >
                    <ChatItemRow
                      session={s}
                      isPinned={pinnedKeys.has(s.key)}
                      onOpen={() => onOpenSession(s.key)}
                      onPin={(label) => onPin(s.key, label)}
                      onUnpin={() => onUnpin(s.key)}
                      onRename={(label) => onRename(s.key, label)}
                    />
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}


// ---------------------------------------------------------------------------
// Right column -- pinned chats
// ---------------------------------------------------------------------------

function PinnedChatItem({
  sessionKey,
  title,
  age,
  onOpen,
  onUnpin,
  onRename,
}: {
  sessionKey: string;
  title: string;
  age: string;
  onOpen: () => void;
  onUnpin: () => void;
  onRename: (label: string) => void;
}) {
  const [editing, setEditing] = useState(false);

  if (editing) {
    return (
      <div className="px-4 py-2.5 flex items-center gap-2">
        <InlineRename
          initialValue={title}
          onSave={(v) => { onRename(v); setEditing(false); }}
          onCancel={() => setEditing(false)}
        />
      </div>
    );
  }

  return (
    <div className="group flex items-center hover:bg-accent/50 transition-colors">
      <button
        onClick={onOpen}
        className="flex-1 min-w-0 text-left px-4 py-2.5 flex items-baseline gap-2"
      >
        <span className="text-xs text-foreground truncate flex-1">{title}</span>
        <span className="shrink-0 w-[4.5rem] h-5 relative">
          <span className="absolute inset-0 flex items-center justify-end text-[11px] text-muted-foreground tabular-nums group-hover:hidden">{age || "\u2014"}</span>
          <span className="absolute inset-0 hidden group-hover:flex items-center justify-end gap-0.5">
            <span
              role="button"
              tabIndex={0}
              onClick={(e) => { e.stopPropagation(); e.preventDefault(); setEditing(true); }}
              className="p-1 rounded hover:bg-accent text-muted-foreground hover:text-foreground"
              title="Rename"
            >
              <Pencil className="w-3 h-3" />
            </span>
            <span
              role="button"
              tabIndex={0}
              onClick={(e) => { e.stopPropagation(); e.preventDefault(); onUnpin(); }}
              className="p-1 rounded hover:bg-accent text-primary hover:text-primary/80"
              title="Unpin"
            >
              <Pin className="w-3 h-3 fill-current" />
            </span>
          </span>
        </span>
      </button>
    </div>
  );
}

function PinnedChatsColumn({
  pins,
  loading,
  onOpenSession,
  onUnpin,
  onRename,
}: {
  pins: { sessionKey: string; label: string | null; pinnedAt: string }[];
  loading: boolean;
  onOpenSession: (key: string) => void;
  onUnpin: (key: string) => void;
  onRename: (key: string, label: string) => void;
}) {
  if (loading) {
    return (
      <div className="flex flex-col h-full min-h-0">
        <div className="text-xs font-medium text-muted-foreground mb-2">Pinned</div>
        <div className="flex-1 min-h-0 bg-card rounded-xl border border-border p-1 space-y-1">
          {Array.from({ length: 3 }).map((_, i) => (
            <div key={i} className="flex items-center gap-2 px-3 py-2.5">
              <Skeleton className="h-3.5 flex-1" />
              <Skeleton className="h-3 w-8" />
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (pins.length === 0) {
    return (
      <div className="flex flex-col h-full min-h-0">
        <div className="text-xs font-medium text-muted-foreground mb-2">Pinned</div>
        <div className="flex-1 min-h-0 bg-card rounded-xl border border-border flex items-center justify-center">
          <div className="text-xs text-muted-foreground text-center px-4 py-6">
            Pin a chat to save it here
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full min-h-0">
      <div className="text-xs font-medium text-muted-foreground mb-2">Pinned</div>
      <div className="flex-1 min-h-0 bg-card rounded-xl border border-border overflow-hidden flex flex-col">
        <div className="flex-1 overflow-y-auto min-h-0">
          <div className="divide-y divide-border">
            {pins.map((p) => {
              const title = displayTitle(p.label || p.sessionKey);
              return (
                <PinnedChatItem
                  key={p.sessionKey}
                  sessionKey={p.sessionKey}
                  title={title}
                  age=""
                  onOpen={() => onOpenSession(p.sessionKey)}
                  onUnpin={() => onUnpin(p.sessionKey)}
                  onRename={(label) => onRename(p.sessionKey, label)}
                />
              );
            })}
          </div>
        </div>
      </div>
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
  const agents = useAgentList();
  const [selectedIndex, setSelectedIndex] = useState(0);
  const navigate = useNavigate();
  const { "*": chatPath } = useParams();
  const [searchParams] = useSearchParams();
  const scrollToMsg = searchParams.get("msg");
  const scrollToMessageIndex = scrollToMsg != null ? parseInt(scrollToMsg, 10) : null;
  const { activeSession, chatNonce, continueSession, clearSession, resetChat, setChatTitle, newSession } = useSession();
  const gw = useContext(GatewayContext);
  const { pins, loading: pinsLoading, pin, unpin } = usePinnedSessions();
  const { onboarded, markOnboarded } = useOnboarded();

  const pinnedKeys = useMemo(() => new Set(pins.map((p) => p.sessionKey)), [pins]);

  // Deferred voice session loading -- we store the key here and load it
  // when voice ends so the runtime key doesn't change mid-call.
  const pendingVoiceSessionRef = useRef<string | null>(null);

  // Convert between session keys (colon-separated) and URL paths (slash-separated)
  // e.g. "agent:triage:aa:abc-123" <-> "agent/triage/aa/abc-123"
  const sessionKeyFromPath = chatPath ? chatPath.replaceAll("/", ":") : null;

  const handleRenameSession = useCallback(async (key: string, label: string) => {
    await renameSession(gw, key, label);
    if (activeSession?.key === key) setChatTitle(label);
  }, [gw, activeSession, setChatTitle]);

  // Mark onboarded once the user sends their first message; rename the chat early
  useEffect(() => {
    if (!onboarded && activeSession) {
      markOnboarded();
      renameSession(gw, activeSession.key, "Introduction");
      setChatTitle("Introduction");
    }
  }, [onboarded, activeSession, markOnboarded, gw, setChatTitle]);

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

    // Try to resolve a title from pins
    const pinEntry = pins.find((p) => p.sessionKey === sessionKeyFromPath);
    if (pinEntry?.label) setChatTitle(pinEntry.label);

    void continueSession(sessionKeyFromPath);
  }, [sessionKeyFromPath, agents, continueSession, pins, setChatTitle]);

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
                  {/* Pinned chats popover */}
                  {pins.length > 0 && (
                    <div className="flex justify-end">
                      <Popover>
                        <PopoverTrigger asChild>
                          <button
                            className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors"
                            title="Pinned chats"
                          >
                            <Pin className="w-3.5 h-3.5" />
                            <span>{pins.length} pinned</span>
                          </button>
                        </PopoverTrigger>
                        <PopoverContent align="end" side="bottom" className="w-72 p-0">
                          <div className="py-1 max-h-72 overflow-y-auto divide-y divide-border">
                            {pins.map((p) => {
                              const title = displayTitle(p.label || p.sessionKey);
                              return (
                                <button
                                  key={p.sessionKey}
                                  onClick={() => openSession(p.sessionKey, title)}
                                  className="w-full text-left px-4 py-2.5 text-xs text-foreground hover:bg-accent/50 transition-colors truncate"
                                >
                                  {title}
                                </button>
                              );
                            })}
                          </div>
                        </PopoverContent>
                      </Popover>
                    </div>
                  )}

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
                        pinnedKeys={pinnedKeys}
                        onPin={(key, label) => void pin(key, label)}
                        onUnpin={(key) => void unpin(key)}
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
      ) : (
        <div className="flex items-center justify-center flex-1 text-sm text-muted-foreground">
          No agents available
        </div>
      )}
    </div>
  );
}
