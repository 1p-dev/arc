import { Search, ChevronDown } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { useState, useRef, useEffect, useMemo, useCallback } from "react";
import { useIsMobile } from "@/hooks/use-mobile";

import { useParams, useNavigate, useSearchParams } from "react-router-dom";
import ChatArtifactWorkspace from "@/components/chat-artifacts/ChatArtifactWorkspace";
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover";
import { Drawer, DrawerTrigger, DrawerContent, DrawerHeader, DrawerTitle, DrawerDescription } from "@/components/ui/drawer";
import { useAgentsMonitor } from "@/monitors/hooks";
import { getAgentAvatarUrl } from "@/lib/agentAvatar";
import { useSession, parseAgentIdFromKey } from "@/contexts/SessionContext";
import { useJobsApi } from "@/gateway/jobsApi";
import { useGatewayStatus } from "@/gateway/hooks";
import type { AgentEntry } from "@/monitors/agents";
import { ChatHomeTabs } from "@/components/chat-home/ChatHomeTabs";
import { ChatSuggestionsRow } from "@/components/chat-home/ChatSuggestionsRow";
import HomeAnnouncementModal from "@/components/HomeAnnouncementModal";


const PHRASES = [
  "All the LLMs you can swing a cat at",
  "The easiest way to take over the world",
  "OpenClaw, tamed and accessible",
  "More power than a Ducati but with less noise",
  "Your agents, actually doing what you asked",
  "Like herding cats, except the cats are helpful",
  "World domination, one polite request at a time",
  "Finally, middle management for robots",
  "Less clicking, more delegating",
  "Skynet, but polite",
  "Your to-do list's worst nightmare",
  "AI that actually turns up to work",
  "The robots are here and they brought ui",
  "Quietly replacing spreadsheets since 2026",
  "More agents than MI5",
  "Like Slack, but things actually get done",
  "Delegation at the speed of thought",
  "The inbox dictatorship you never knew you needed",
  "Your personal Jarvis, minus the billionaire",
  "Too many agents? No such thing",
  "Automate the boring bits, keep the glory",
  "Runs best when you're not looking",
  "A thousand monkeys, but they all have PhDs",
  "Ask nicely and watch it happen",
  "The back office nobody told you about",
  "Surprisingly good at following instructions",
  "Not quite sentient, but very keen",
  "Intelligence sold separately. Just kidding",
  "More intelligence per square pixel",
  "Putting the smart in smart casual",
  "Brains on tap, ego not included",
  "Clever enough to help, wise enough to ask first",
  "Won't tell you your idea is brilliant when it isn't",
  "AI that occasionally says no",
  "All signal, no sycophancy",
  "Helpful without the grovelling",
  "Board-room power in bedroom slippers",
  "All the capability, none of the PowerPoint",
  "Like a Fortune 500 but in pyjamas",
  "Corporate intelligence without the corporate",
  "The curiosity of a five-year-old with a research grant",
  "Childlike wonder, grown-up résumé",
  "Enthusiastic as a puppy, smart as a professor",
  "Asks why five times then solves it anyway",
  "Usually right, always confident",
  "Wrong sometimes, but fast about it",
  "Your excuse to leave early",
  "Does the work while you take the credit",
  "Finally, a reason to stop pretending to be busy",
  "HAL 9000 but with less of the crazy",
  "Less Terminator, more personal assistant",
  "Ships on Tuesday, not next quarter",
  "Think bigger, type less"
];

const FLAP = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789#@*&!?/\\|";

function flapChar(ref: string) {
  if (!/[a-zA-Z0-9]/.test(ref)) return ref;
  return FLAP[Math.floor(Math.random() * FLAP.length)];
}

function shuffle<T>(arr: T[]): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function RotatingPhrase() {
  const [order] = useState(() => shuffle(PHRASES));
  const [index, setIndex] = useState(0);
  const [display, setDisplay] = useState<string[]>([]);
  const phrase = order[index];

  useEffect(() => {
    const target = phrase.split("");
    const len = target.length;
    const settled = new Array<boolean>(len).fill(false);
    const current = target.map((c) => (/[a-zA-Z0-9]/.test(c) ? flapChar(c) : c));
    setDisplay([...current]);

    let tick = 0;
    const interval = setInterval(() => {
      tick++;
      const settleUpTo = tick;
      let done = true;

      for (let i = 0; i < len; i++) {
        if (settled[i]) continue;
        if (!/[a-zA-Z0-9]/.test(target[i])) {
          settled[i] = true;
          current[i] = target[i];
          continue;
        }
        if (i <= settleUpTo) {
          settled[i] = true;
          current[i] = target[i];
        } else {
          done = false;
          current[i] = flapChar(target[i]);
        }
      }

      setDisplay([...current]);
      if (done) clearInterval(interval);
    }, 25);

    const revealMs = len * 25 + 200;
    const next = setTimeout(
      () => setIndex((prev) => (prev + 1) % order.length),
      revealMs + 10000,
    );

    return () => { clearInterval(interval); clearTimeout(next); };
  }, [index, phrase, order.length]);

  const words = phrase.split(" ");
  let offset = 0;

  return (
    <span className="inline-flex flex-wrap justify-center gap-x-[0.35em] font-mono tracking-wide" aria-label={phrase}>
      {words.map((word, wi) => {
        const start = offset;
        offset += word.length + 1;
        return (
          <span key={wi} className="inline-flex">
            {word.split("").map((targetChar, ci) => (
              <span key={ci} className="inline-block relative">
                <span className="invisible" aria-hidden="true">{targetChar}</span>
                <span className="absolute inset-0 flex items-center justify-center">
                  {display[start + ci] ?? "\u00A0"}
                </span>
              </span>
            ))}
          </span>
        );
      })}
    </span>
  );
}


const AGENT_COLOURS = [
  "bg-sky-100 text-[hsl(var(--status-running))]", "bg-teal-100 text-teal-700",
  "bg-purple-100 text-brand-icon", "bg-amber-100 text-[hsl(var(--status-warn))]",
  "bg-rose-100 text-rose-700", "bg-emerald-100 text-[hsl(var(--status-done))]",
  "bg-indigo-100 text-indigo-700", "bg-orange-100 text-[hsl(var(--status-warn))]",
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
  const isMobile = useIsMobile();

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
      if (!isMobile) {
        setTimeout(() => inputRef.current?.focus(), 50);
      }
    } else {
      setSearch("");
    }
  }, [open, isMobile]);

  // Solo-agent setups: skip the popover trigger entirely. A chevron next to
  // a single-item picker is an empty-dropdown footgun ("dropdown with
  // nothing to drop"). Just render the avatar as a static badge.
  if (agents.length <= 1) {
    return (
      <span
        className="flex items-center shrink-0"
        title={`Talking to ${name}`}
      >
        <img
          src={getAgentAvatarUrl(selected ?? { name })}
          alt={name}
          className="w-8 h-8 rounded-full object-cover"
        />
      </span>
    );
  }

  const searchBox = (
    <div className="p-2 border-b border-border">
      <div className="relative">
        <Search className="absolute left-2 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-muted-foreground" />
        <input
          ref={inputRef}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search agents..."
          className="w-full bg-muted rounded-xl pl-7 pr-3 py-2 text-sm text-foreground placeholder:text-muted-foreground outline-none focus:ring-1 focus:ring-ring"
        />
      </div>
    </div>
  );

  const agentList = (
    <div className="py-1">
      {filtered.map(({ agent, index }) => {
        const aName = agentDisplayName(agent);
        const isSelected = index === selectedIndex;
        const profile = agent.profile;
        return (
          <button
            key={agent.id}
            onClick={() => { onSelect(index); setOpen(false); }}
            className={`w-full flex items-start gap-3 px-3 py-3 text-left hover:bg-accent transition-colors ${
              isSelected ? "bg-accent" : ""
            }`}
          >
            <img src={getAgentAvatarUrl(agent)} alt={aName} className="w-9 h-9 rounded-full object-cover shrink-0 mt-0.5" />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span className="text-sm font-medium text-foreground">{aName}</span>
                {isSelected && (
                  <span className="w-1.5 h-1.5 rounded-full bg-primary shrink-0" />
                )}
              </div>
              <div className="text-[11px] text-muted-foreground line-clamp-1 mt-0.5">
                {profile ? profile.strengths : agentSubtitle(agent)}
              </div>
            </div>
          </button>
        );
      })}
      {filtered.length === 0 && (
        <div className="px-3 py-4 text-xs text-muted-foreground text-center">No agents found</div>
      )}
    </div>
  );

  // Mobile: a bottom sheet is far easier to tap + scroll than a tiny popover.
  if (isMobile) {
    return (
      <Drawer open={open} onOpenChange={setOpen}>
        <DrawerTrigger asChild>
          <button
            className="flex items-center gap-1.5 shrink-0 rounded-full pl-1 pr-2.5 py-1 bg-muted/60 hover:bg-accent transition-colors"
            title={`Talking to ${name}`}
          >
            <img src={getAgentAvatarUrl(selected ?? { name })} alt={name} className="w-8 h-8 rounded-full object-cover" />
            <span className="text-sm font-medium text-foreground max-w-[120px] truncate">{name}</span>
            <ChevronDown className="w-4 h-4 text-muted-foreground shrink-0" />
          </button>
        </DrawerTrigger>
        <DrawerContent className="max-h-[85vh]">
          <DrawerHeader className="pb-2 text-left">
            <DrawerTitle>Switch agent</DrawerTitle>
            <DrawerDescription>Choose which agent to chat with.</DrawerDescription>
          </DrawerHeader>
          {searchBox}
          <div className="overflow-y-auto pb-[env(safe-area-inset-bottom)]">
            {agentList}
          </div>
        </DrawerContent>
      </Drawer>
    );
  }

  // Desktop: compact popover anchored to the avatar.
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button className="flex items-center gap-1.5 shrink-0 group" title={`Talking to ${name}`}>
          {/* Always renders a face via the helper — uploaded avatar or DiceBear seeded fallback. */}
          <img src={getAgentAvatarUrl(selected ?? { name })} alt={name} className="w-8 h-8 rounded-full object-cover" />
          <ChevronDown className="w-3 h-3 text-muted-foreground group-hover:text-foreground transition-colors" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" side="top" className="w-72 p-0">
        {searchBox}
        <div className="max-h-72 overflow-y-auto">
          {agentList}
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
  const agents = useMemo(() => agentsData?.agents ?? [], [agentsData?.agents]);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const navigate = useNavigate();
  const { "*": chatPath } = useParams();
  const isMobile = useIsMobile();
  const [searchParams] = useSearchParams();
  const isForgeBootstrap = searchParams.get("forge") === "gallery";
  const flowEditPath = searchParams.get("flowEdit");
  const flowEditWsId = searchParams.get("wsId");
  const flowEditName = searchParams.get("flowName");
  const scrollToMsg = searchParams.get("msg");
  const scrollToMessageIndex = scrollToMsg != null ? parseInt(scrollToMsg, 10) : null;
  const { activeSession, loading: sessionLoading, chatNonce, continueSession, clearSession, resetChat } = useSession();
  const api = useJobsApi();
  const { status: gwStatus } = useGatewayStatus();

  // Deferred voice session loading -- we store the key here and load it
  // when voice ends so the runtime key doesn't change mid-call.
  const pendingVoiceSessionRef = useRef<string | null>(null);

  // While a voice call is in flight, `onVoiceSessionCreated` navigates so the
  // layout flips to chat mode -- but if `runtimeKey` followed the URL the
  // ChatArtifactWorkspace would remount and the VoiceOrb would die. We capture
  // the runtimeKey at the moment voice reports a session, then hold it stable
  // until the call ends.
  const [voiceFrozenRuntimeKey, setVoiceFrozenRuntimeKey] = useState<string | null>(null);

  // Same trick for text chats started from this page mount: when the first
  // user message fires, the URL flips from `/` -> `/chat/<key>` and the
  // renderSessionKey transitions from undefined to the real session key. If
  // `runtimeKey` followed that, CAW would remount mid-send, wipe the optimistic
  // user message, show a ChatSkeleton until chat.history reloads, then surface
  // the persisted user message above the assistant reply. We freeze the React
  // key at its pre-navigate value until the user resets the chat, switches
  // agent, or navigates to a different session.
  const [startedSessionKey, setStartedSessionKey] = useState<string | null>(null);
  const [frozenRuntimeKey, setFrozenRuntimeKey] = useState<string | null>(null);
  const runtimeKeyRef = useRef<string>("");

  // Convert between session keys (colon-separated) and URL paths (slash-separated)
  // e.g. "agent:triage:aa:abc-123" <-> "agent/triage/aa/abc-123"
  const sessionKeyFromPath = chatPath ? chatPath.replaceAll("/", ":") : null;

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

    // Skip continueSession for brand-new Forge/flow-edit sessions. These
    // have no server-side history yet, and calling continueSession would
    // reset initialMessages and wipe any in-progress conversation.
    if (!isForgeBootstrap && !flowEditPath) {
      void continueSession(sessionKeyFromPath);
    }
  }, [sessionKeyFromPath, agents, continueSession, isForgeBootstrap, flowEditPath]);


  // Helper: reset chat and clear session from URL
  const handleResetChat = useCallback(() => {
    setStartedSessionKey(null);
    setFrozenRuntimeKey(null);
    resetChat();
    navigate("/", { replace: true });
  }, [resetChat, navigate]);

  // When the first message is sent (text or audio), update the URL immediately
  // so the system knows we're on a chat page. Pre-set sessionConsumedRef so the
  // deep-link effect doesn't fire continueSession (which would remount).
  // Also freeze the React key on CAW at its pre-navigate value so the URL flip
  // does not remount the chat subtree (which would wipe the optimistic user
  // message and surface a ChatSkeleton until chat.history reloads).
  const handleChatStarted = useCallback((newSessionKey: string) => {
    sessionConsumedRef.current = newSessionKey;
    setStartedSessionKey(newSessionKey);
    setFrozenRuntimeKey(runtimeKeyRef.current);
    navigate(`/chat/${newSessionKey.replaceAll(":", "/")}`, { replace: true });
  }, [navigate]);

  // Sync dropdown when activeSession changes (e.g. loading a former session)
  useEffect(() => {
    if (!activeSession?.agentId || agents.length === 0) return;
    const idx = agents.findIndex((a) => a.id === activeSession.agentId);
    if (idx >= 0 && idx !== selectedIndex) setSelectedIndex(idx);
  }, [activeSession?.agentId, agents, selectedIndex]);

  // Keep index in bounds when the agent list changes
  const safeIndex = agents.length === 0 ? -1 : Math.min(selectedIndex, agents.length - 1);
  const selected = safeIndex >= 0 ? agents[safeIndex] : undefined;
  const name = selected ? agentDisplayName(selected) : "Agent";

  // Build the runtime key -- changes when agent or session changes so the runtime remounts.
  // Include chatNonce so that resetChat() without an active session still remounts.
  // Use the URL-derived session key as the fallback so the runtime key is
  // stable from the first render through continueSession's resolve. Without
  // this, `activeSession?.key` starts undefined and Index falls back to a
  // `${agentId}:${chatNonce}` placeholder, then flips to the real key once
  // continueSession completes -- forcing a full ChatArtifactWorkspace
  // unmount/remount. That remount wrecks any right-panel state set on the
  // initial mount (the Forge gallery pane in particular).
  // The route is the source of truth for which chat is open. This prevents
  // stale in-memory session state from winning when we navigate straight into
  // a brand-new Forge session that has no persisted history yet.
  const renderSessionKey = sessionKeyFromPath ?? activeSession?.key ?? undefined;
  const baseRuntimeKey = `${selected?.id ?? "none"}:${chatNonce}`;
  // While voice is mid-call, hold the captured pre-voice runtimeKey so the
  // navigate to /chat/<voice-key> doesn't remount CAW and kill the orb.
  // While a text chat is mid-send from this page mount, `frozenRuntimeKey`
  // holds the pre-navigate value so the `/` -> `/chat/<key>` URL flip doesn't
  // remount the chat subtree.
  const runtimeKey = voiceFrozenRuntimeKey ?? frozenRuntimeKey ?? renderSessionKey ?? baseRuntimeKey;
  runtimeKeyRef.current = runtimeKey;

  // Drive the chat's loading skeleton: we're loading either while the session
  // store fetch is in flight, or while a deep-linked session key hasn't yet
  // resolved to its loaded history (the pre-continueSession frame). Forge /
  // flow-edit sessions never fetch history (they start blank), so they aren't
  // "loading". Once this goes false on an empty thread, the skeleton drops to
  // the quiet empty state instead of reading as a perpetual loader.
  const historyLoading =
    sessionLoading ||
    (!!sessionKeyFromPath && !isForgeBootstrap && !flowEditPath && activeSession?.key !== sessionKeyFromPath);

  // Release the text-chat freeze if the URL navigates to a different session
  // than the one we just started (e.g. clicking a different chat in the
  // sidebar). The new session needs a clean remount.
  useEffect(() => {
    if (!startedSessionKey) return;
    if (sessionKeyFromPath && sessionKeyFromPath !== startedSessionKey) {
      setStartedSessionKey(null);
      setFrozenRuntimeKey(null);
    }
  }, [sessionKeyFromPath, startedSessionKey]);

  // Any caller of resetChat() bumps chatNonce. The Sidebar's "New chat" button
  // and the topbar logo both go through resetChat() without touching the
  // Index-local freeze, so without this the runtimeKey would stay pinned to
  // the prior session's frozen value and CAW would not remount.
  useEffect(() => {
    setStartedSessionKey(null);
    setFrozenRuntimeKey(null);
  }, [chatNonce]);
  const [persistedSessionKind, setPersistedSessionKind] = useState<string | null>(null);

  useEffect(() => {
    if (!renderSessionKey || gwStatus !== "connected") {
      setPersistedSessionKind(null);
      return;
    }
    let cancelled = false;
    api.getSessionIndexEntry(renderSessionKey).then((entry) => {
      if (cancelled) return;
      setPersistedSessionKind(entry?.kind ?? null);
    }).catch(() => {
      if (cancelled) return;
      setPersistedSessionKind(null);
    });
    return () => { cancelled = true; };
  }, [renderSessionKey, gwStatus, api]);

  useEffect(() => {
    if (!isForgeBootstrap || !renderSessionKey) return;
    setPersistedSessionKind((current) => current ?? "forge");
  }, [isForgeBootstrap, renderSessionKey]);

  const isForgeSession = isForgeBootstrap || persistedSessionKind === "forge";

  const flowEditTarget = useMemo(() => {
    if (!flowEditPath || !flowEditWsId) return undefined;
    return { workspaceId: flowEditWsId, path: flowEditPath, flowName: flowEditName ?? undefined };
  }, [flowEditPath, flowEditWsId, flowEditName]);

  // Operator clicked the Run button on an llm-stepped flow in the
  // library. The library opens this chat (the agent IS the driver for
  // an llm-stepped flow) and tags the URL with `?autoStart=1`. Inject
  // a one-shot user message so the agent immediately starts the flow
  // via flow_step instead of waiting for the operator to type.
  const autoStartFlow = searchParams.get("autoStart") === "1";
  const flowAutoSend = useMemo(() => {
    if (!autoStartFlow || !flowEditTarget?.flowName) return undefined;
    const name = flowEditTarget.flowName;
    return {
      text: `Start the flow '${name}' now.`,
      displayText: `Start the flow '${name}' now.`,
      extraSystemPrompt:
        `The operator clicked the Run button for the llm-stepped flow '${name}'. ` +
        `Start it immediately by calling flow_step({action:"start", flowName:"${name}"}) ` +
        `and walk through each step the runtime returns. Do not ask the operator for ` +
        `permission to start — they already gave it.`,
    } as const;
  }, [autoStartFlow, flowEditTarget?.flowName]);

  // Resolve the agent's named workspace for the right panel
  const [agentWorkspaceId, setAgentWorkspaceId] = useState<string | undefined>();
  useEffect(() => {
    const agentId = selected?.id;
    if (!agentId || gwStatus !== "connected") { setAgentWorkspaceId(undefined); return; }
    let cancelled = false;
    api.listNamedWorkspaces().then((workspaces) => {
      if (cancelled) return;
      const ws = workspaces.find((w) => w.agentId === agentId && (w.kind === "agent" || w.kind === "workspace" || !w.kind));
      setAgentWorkspaceId(ws?.id);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [selected?.id, gwStatus, api]);

  // When a session is active, derive the agent from the session key (not the dropdown)
  const effectiveAgentId = parseAgentIdFromKey(renderSessionKey ?? "") ?? selected?.id ?? "none";

  const handleAgentSelect = (index: number) => {
    setSelectedIndex(index);
    setStartedSessionKey(null);
    setFrozenRuntimeKey(null);
    resetChat();
    // Preserve flow-edit context: switching agent rewires the session
    // key to the new agent but keeps the flow params + deterministic
    // slug so each (agent, flow) pair gets its own resumable session.
    if (flowEditTarget) {
      const nextAgent = agents[index]?.id ?? "main";
      const slug = `${flowEditTarget.workspaceId}::${flowEditTarget.path}`
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 120);
      const sessionKey = `agent:${nextAgent}:aa:flow-edit-${slug}`;
      const params = new URLSearchParams({
        flowEdit: flowEditTarget.path,
        wsId: flowEditTarget.workspaceId,
        ...(flowEditTarget.flowName ? { flowName: flowEditTarget.flowName } : {}),
      });
      navigate(`/chat/${sessionKey.replaceAll(":", "/")}?${params}`, { replace: true });
      return;
    }
    navigate("/", { replace: true });
  };

  return (
    // h-full (not `absolute inset-0`) so the page respects main's
    // paddingBottom — otherwise an absolute child fills main's padding-box
    // and the composer ends up underneath the mobile bottom-tab nav.
    <div className="h-full w-full flex flex-col">
      {selected ? (
        <ChatArtifactWorkspace
          key={runtimeKey}
          agentName={effectiveAgentId}
          sessionKey={renderSessionKey}
          initialMessages={activeSession && activeSession.key === renderSessionKey ? activeSession.messages : undefined}
          namedWorkspaceId={agentWorkspaceId}
          scrollToMessageIndex={scrollToMessageIndex}
          forgeGallery={isForgeSession}
          flowEditTarget={flowEditTarget}
          onNewChat={handleResetChat}
          onChatStarted={handleChatStarted}
          onVoiceSessionCreated={(key) => {
            pendingVoiceSessionRef.current = key;
            // Capture the current runtimeKey before navigating, so the URL
            // change below doesn't trigger a CAW remount mid-call. Same-session
            // voice (already on /chat/<key>) freezes on its own key, which is a
            // no-op; new-session voice (from homepage) freezes on the base key.
            setVoiceFrozenRuntimeKey(runtimeKey);
            // Immediately update URL so centerOnEmpty goes false and the
            // system knows we're in a chat. No continueSession here -- that
            // would remount and kill the VoiceOrb mid-connection.
            sessionConsumedRef.current = key;
            navigate(`/chat/${key.replaceAll(":", "/")}`, { replace: true });
          }}
          onVoiceEnd={() => {
            const key = pendingVoiceSessionRef.current;
            pendingVoiceSessionRef.current = null;
            // Release the freeze; CAW now remounts cleanly with the voice
            // session key, and continueSession populates the new runtime.
            setVoiceFrozenRuntimeKey(null);
            if (key && !activeSession) {
              void continueSession(key);
            }
          }}
          autoSendMessage={flowAutoSend}
          centerOnEmpty={!chatPath && !isMobile}
          historyLoading={historyLoading}
          welcomeMessage={
            isForgeSession ? null : flowEditTarget ? (
              <div className="w-full max-w-[795px] mx-auto px-3 pb-6">
                <div className="rounded-lg border border-brand-icon/30 bg-brand-icon/5 px-5 py-4 shadow-[0_2px_12px_-4px_hsl(var(--brand-icon)/0.2)]">
                  <div className="text-[11px] font-bold uppercase tracking-wider text-brand-icon">
                    Flow editor
                  </div>
                  <div className="text-[15px] font-bold text-foreground mt-1">
                    Editing {flowEditTarget.flowName ?? flowEditTarget.path.split(/[\\/]/).pop()}
                  </div>
                  <div className="text-[13px] text-muted-foreground mt-1 leading-snug">
                    Ask the editor to add, rename, or reorder steps; tweak triggers; or describe new behaviour. Each accepted change writes back to <span className="font-mono text-[12px] text-foreground">{flowEditTarget.path}</span>.
                  </div>
                </div>
              </div>
            ) : (
              <div className="w-full space-y-6 pb-6">
                <HomeAnnouncementModal />
                <ChatHomeTabs activeKey="all" />
                <div className="w-full max-w-[795px] mx-auto px-3 text-center">
                  <h2 className="text-sm font-medium text-muted-foreground">
                    <RotatingPhrase />
                  </h2>
                </div>
              </div>
            )
          }
          centerFooter={
            selected && !isForgeSession && !flowEditTarget ? (
              /*
               * Figma `Homepage - chat` empty state below composer:
               *   3. ChatSuggestionsRow — 3 starter prompt cards
               *   4. RecentChatsGrid    — "Chat history" with 3 cards
               *
               * Previously this slot also rendered `<DashboardHome />`
               * (Agents row + Recent Messages + Recent Jobs), but the
               * combined centerFooter became tall enough that the
               * "center on empty" math pushed the COMPOSER above the
               * viewport on tall screens — operator literally couldn't
               * see where to type. Dashboard content already lives at
               * `/dashboard`; the new-chat surface stays focused on
               * suggestions + recent chats per the Figma.
               */
              <div className="w-full space-y-8 mt-6 mb-4 relative z-30">
                <ChatSuggestionsRow />
              </div>
            ) : selected ? (
              <div className="w-full max-w-[795px] mx-auto px-3 mt-1 md:-mt-6 flex justify-end relative z-30">
                <button
                  onClick={() => navigate(`/search?scope=sessions&agent=${encodeURIComponent(selected.id)}`)}
                  className="text-xs text-muted-foreground/60 hover:text-foreground transition-colors"
                >
                  Chat history &rarr;
                </button>
              </div>
            ) : null
          }
          composerExtra={
            <AgentSelector agents={agents} selectedIndex={safeIndex} onSelect={handleAgentSelect} />
          }
          placeholder={isForgeSession ? "Write to the forge..." : flowEditTarget ? "Edit this flow..." : `Ask ${name} something...`}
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
