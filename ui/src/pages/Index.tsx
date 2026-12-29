import { Search, ChevronDown, Users } from "lucide-react";
import { ComposerActionTooltip, EXPANDING_CONTROL_TOOLTIP_DELAY_MS } from "@/components/chat/ComposerActionTooltip";
import { useState, useRef, useEffect, useLayoutEffect, useMemo, useCallback } from "react";
import { useIsMobile } from "@/hooks/use-mobile";
import { useChatRuntimeKey } from "@/hooks/useChatRuntimeKey";

import { useNavigate, useSearchParams, useLocation } from "react-router-dom";
import {
  consumeChatKickoffState,
  resolveChatKickoffAutoSend,
  type ChatKickoffState,
} from "@/lib/chatKickoff";
import { isWelcomeSessionKey, WELCOME_KICKOFF } from "@/lib/welcomeSession";
import ChatArtifactWorkspace from "@/components/chat-artifacts/ChatArtifactWorkspace";
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Drawer, DrawerTrigger, DrawerContent, DrawerHeader, DrawerTitle, DrawerDescription } from "@/components/ui/drawer";
import { useAgentsMonitor, useSessionGroup } from "@/monitors/hooks";
import { useAgentUsage, rankAgentsByUsage, type AgentUsageMap } from "@/hooks/useAgentUsage";
import { canChatWithAgent, composerAgentChip, composerControlsForAgent, filterChatCapableAgents, isAcpHarnessSession, isEngramSession, isRemoteAgent, resolveChatAgent, routeAgentOutsideScope } from "@/lib/agent-detail-policy";
import { RemoteAgentBadge } from "@/components/agents/RemoteAgentBadge";
import { PASSTHROUGH_AGENT_ID } from "@/lib/agent-project-policy";
import { composerPlaceholder } from "@/lib/composer-placeholder";
import { passthroughModelLabel } from "@/lib/passthrough-model-label";
import { useChatModelOptional } from "@/contexts/ChatModelContext";
import {
  acpHarnessAgentLike,
  acpHarnessDisplayName,
  acpHarnessIdFromSessionKey,
  harnessChatAddressee,
  harnessSubagentOfChat,
  isAcpSessionEnded,
} from "@/lib/acp-harness";
import { HarnessSubagentNotice } from "@/components/chat/HarnessSubagentNotice";
import { useAdoptChatProject } from "@/hooks/useAdoptChatProject";
import { useProjectScopedAgentsState } from "@/hooks/useProjectLinks";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { cn } from "@/lib/utils";
import { selectorTriggerOpen, selectorChevron, selectorPanelMotion } from "@/components/chat/selectorSource";
import { useSession, parseAgentIdFromKey } from "@/contexts/SessionContext";
import { useSidebarCollapse } from "@/contexts/SidebarCollapseContext";
import { useProject } from "@/contexts/ProjectContext";
import { useJobsApi } from "@/gateway/jobsApi";
import { useGatewayStatus } from "@/gateway/hooks";
import { chatComposerDraftId } from "@/lib/composer-drafts";
import {
  resolveBlankChatAgentIndexAfterProjectSwitch,
  type BlankChatDraftSnapshot,
} from "@/lib/blank-chat-project-switch";
import { parseChatRoute } from "@/lib/chat-routes";
import { resolveSidebarAllProjects, useSidebarProjectScope } from "@/lib/sidebar-project-scope";
// This page rewrites its own URL as you use it (canonicalising /chat/main,
// moving to the session path on the first message, deep-linking the chosen
// agent). Every one of those stays inside the same window, so each carries the
// compact presentation's parameters forward -- otherwise a reload or a copied
// link comes back as the full app shell in a Sidekick chat window.
import { withPresentationSearch } from "@/lib/presentation";
import { usePresentation } from "@/contexts/PresentationContext";
import {
  newChatPathForSelection,
  sidebarAgentSelectionAfterChatOpen,
} from "@/lib/sidebar-agent-scope";
import type { AgentEntry } from "@/monitors/agents";
import { NewChatAgentNote } from "@/components/chat/NewChatAgentNote";
import { NewChatProjectLine } from "@/components/chat/NewChatProjectLine";
import { HomeNotices } from "@/components/chat-home/notices/HomeNotices";
import { PlayerOneInlineMark } from "@/components/PlayerOneInlineMark";
import { ChatPageLoadingState } from "@/components/chat/OpenedChatLoadingState";
import HomeAnnouncementModal from "@/components/HomeAnnouncementModal";
import {
  parseEntryNavigationTarget,
  type EntryNavigationTarget,
} from "@/components/assistant-ui/entry-navigation";

/** Footer notice for an ENDED ACP coding-harness child chat. Live ACP chats
 *  get the ordinary composer (direct typing became a prompt turn on the named
 *  harness session); once the session has deliberately finished -- runtime
 *  metadata cleared, or a one-shot whose task completed -- the chat reverts to
 *  read-only with this notice. The parent key comes from the session-group
 *  query ChatHeaderControls already issues for this chat (same react-query
 *  key), so this resolves from cache without extra runtime reads. */
function AcpEndedNotice({ sessionKey }: { sessionKey: string }) {
  const navigate = useNavigate();
  const group = useSessionGroup(sessionKey);
  // The server echoes the canonical active key; match members on it so key
  // canonicalisation can't hide the row for the chat we're looking at.
  const activeKey = group?.activeKey ?? sessionKey;
  const parentKey = group?.members.find((member) => member.key === activeKey)?.parentKey;
  const harnessName = acpHarnessDisplayName(acpHarnessIdFromSessionKey(sessionKey));
  return (
    <>
      {`This ${harnessName} session has ended.`}
      {parentKey ? (
        <button
          type="button"
          className="ml-1.5 underline underline-offset-2 hover:text-foreground"
          onClick={() => navigate(`/chat/${parentKey.replaceAll(":", "/")}`)}
        >
          Open the original chat
        </button>
      ) : null}
    </>
  );
}

/** Static composer badge for a harness chat of no harness agent: the harness
 *  product mark + name instead of the agent picker. A harness agent's chat
 *  shows the agent's own chip (`harnessChatAddressee`). No RPCs. */
function AcpHarnessBadge({ sessionKey }: { sessionKey: string }) {
  const agentLike = acpHarnessAgentLike(sessionKey);
  if (!agentLike) return null;
  return (
    <span className="flex items-center gap-1.5 shrink-0 p-1" title={`Talking to ${agentLike.name}`}>
      <img
        data-agent-avatar-target
        src={getAgentAvatarUrl(agentLike)}
        onError={handleAvatarError(agentLike)}
        alt={agentLike.name}
        className="h-8 w-8 rounded-full object-cover"
      />
      <span className="hidden max-w-[110px] truncate text-xs text-foreground min-[500px]:inline">
        {agentLike.name}
      </span>
    </span>
  );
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
  chatAgent,
  onSelect,
  usage,
}: {
  agents: AgentEntry[];
  selectedIndex: number;
  /** The agent the open chat talks to, from the whole roster (#826). */
  chatAgent?: AgentEntry;
  onSelect: (index: number) => void;
  usage: AgentUsageMap;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  // Whether the agent list is scrolled away from the top -- drives the search
  // box's lower shadow so it only appears once content slides under it.
  const [scrolled, setScrolled] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const isMobile = useIsMobile();

  const { shown: selected, currentId } = composerAgentChip({ scoped: agents, selectedIndex, chatAgent });
  const name = selected ? agentDisplayName(selected) : "?";

  const filtered = useMemo(() => {
    const q = search.toLowerCase();
    const matched = agents
      .map((a, i) => ({ agent: a, index: i }))
      .filter(
        ({ agent }) =>
          agentDisplayName(agent).toLowerCase().includes(q) ||
          agentSubtitle(agent).toLowerCase().includes(q) ||
          (agent.profile?.strengths ?? "").toLowerCase().includes(q) ||
          false,
      );
    // Order by usage (main pinned first, then the standard trio before other
    // unused agents), keeping each agent's original index so onSelect still
    // maps back to the parent's agent array.
    const order = rankAgentsByUsage(matched.map((m) => m.agent), usage, ["main", "general", "passthrough"]);
    const rank = new Map(order.map((a, i) => [a.id, i]));
    return matched.sort((x, y) => (rank.get(x.agent.id) ?? 0) - (rank.get(y.agent.id) ?? 0));
  }, [agents, search, usage]);

  useEffect(() => {
    if (open) {
      // Don't auto-focus search on mobile -- it opens the keyboard
      if (!isMobile) {
        setTimeout(() => inputRef.current?.focus(), 50);
      }
    } else {
      setSearch("");
      setScrolled(false);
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
          data-agent-avatar-target
          src={getAgentAvatarUrl(selected ?? { name })}
          onError={handleAvatarError(selected ?? { name })}
          alt={name}
          className="h-9 w-9 rounded-full object-cover md:h-8 md:w-8"
        />
      </span>
    );
  }

  // Search sits flush against the top of the panel -- no inset box, no border,
  // no margin. A soft downward shadow on its lower edge (instead of a divider
  // line) lifts it above the list. rounded-t-xl follows the panel's corners.
  const searchBox = (
    <div className={cn("relative z-10 rounded-t-xl bg-popover transition-shadow", scrolled && "shadow-[0_5px_8px_-4px_rgba(0,0,0,0.18)]")}>
      <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground pointer-events-none" />
      <input
        ref={inputRef}
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        placeholder="Search agents..."
        className="w-full bg-transparent rounded-t-xl pl-9 pr-3 py-2.5 text-sm text-foreground placeholder:text-muted-foreground outline-none"
      />
    </div>
  );

  const agentList = (
    <div className="py-1">
      {filtered.map(({ agent, index }) => {
        const aName = agentDisplayName(agent);
        const isSelected = agent.id === currentId;
        const profile = agent.profile;
        return (
          <button
            type="button"
            key={agent.id}
            onClick={() => { onSelect(index); setOpen(false); }}
            className={cn(
              // At least the model/provider row height; grows to fit a second
              // line. Name is inline and the description flows after it, wrapping
              // onto a second line (clamped at 2). Selected = dark, hover = grey.
              "w-full flex items-center gap-2 px-2.5 min-h-[3rem] py-1.5 text-left transition-colors",
              isSelected ? "bg-primary" : "hover:bg-accent",
            )}
          >
            <img src={getAgentAvatarUrl(agent)} onError={handleAvatarError(agent)} alt={aName} className="w-7 h-7 rounded-full object-cover shrink-0" />
            <div className={cn("min-w-0 flex-1 text-[11px] leading-snug line-clamp-2", isSelected ? "text-primary-foreground/70" : "text-muted-foreground")}>
              <span className={cn("text-[13px] font-medium", isSelected ? "text-primary-foreground" : "text-foreground")}>{aName}</span>
              {/* Where a person chooses who to talk to, so where it matters
                  most that an agent running on somebody else's installation is
                  not picked by mistake. Inline and `align-middle`, the way the
                  shared `AgentPicker` marks the same fact. */}
              {isRemoteAgent(agent) && <><RemoteAgentBadge className="align-middle" />{" "}</>}
              {isSelected && (
                <span className="inline-block align-middle mx-1.5 w-1.5 h-1.5 rounded-full bg-white" />
              )}
              {" "}
              {profile ? profile.strengths : agentSubtitle(agent)}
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
        <ComposerActionTooltip
          icon={<Users className="h-4 w-4" />}
          title="Agent"
          description={`You are talking to ${name}. Switch to another agent for this chat.`}
          delayMs={EXPANDING_CONTROL_TOOLTIP_DELAY_MS}
          suppressed={open}
        >
        <DrawerTrigger asChild>
          <button
            type="button"
            className="flex min-h-11 shrink-0 items-center gap-1.5 rounded-full bg-muted/60 p-1 transition-colors hover:bg-accent min-[500px]:pr-2.5"
            aria-label={`Talking to ${name}`}
          >
            <img data-agent-avatar-target src={getAgentAvatarUrl(selected ?? { name })} onError={handleAvatarError(selected ?? { name })} alt={name} className="h-9 w-9 rounded-full object-cover" />
            <span className="hidden max-w-[84px] truncate text-xs font-normal text-foreground min-[500px]:inline">{name}</span>
            <ChevronDown className="hidden h-5 w-5 shrink-0 text-muted-foreground min-[500px]:block" />
          </button>
        </DrawerTrigger>
        </ComposerActionTooltip>
        <DrawerContent>
          <DrawerHeader className="pb-2 text-left">
            <DrawerTitle>Switch agent</DrawerTitle>
            <DrawerDescription>Choose which agent to chat with.</DrawerDescription>
          </DrawerHeader>
          {searchBox}
          <div
            className="overflow-y-auto"
            onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 0)}
          >
            {agentList}
          </div>
        </DrawerContent>
      </Drawer>
    );
  }

  // Desktop: compact popover anchored to the avatar. Non-modal so a second
  // click on the avatar toggles it shut (a modal popover fights the trigger's
  // own toggle and re-opens). The cross-menu race -- the model picker is a modal
  // DropdownMenu whose focus-restore-on-close yanked focus out of here and
  // snapped us shut -- is handled by ignoring focus-outside on the content
  // (real outside *clicks* still dismiss).
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <ComposerActionTooltip
        icon={<Users className="h-4 w-4" />}
        title="Agent"
        description={`You are talking to ${name}. Switch to another agent for this chat.`}
        delayMs={EXPANDING_CONTROL_TOOLTIP_DELAY_MS}
        suppressed={open}
      >
      <PopoverTrigger asChild>
        {/* type=button: the composer is a <form>, and a default-type button
            submits it -- that tore the popover down on the first click (open
            then immediately close). */}
        <button
          type="button"
          className={cn(
            "flex items-center gap-1.5 shrink-0 group rounded-full p-1 transition-colors",
            // Shared "selected source" highlight while open, see selectorSource.
            selectorTriggerOpen,
          )}
          aria-label={`Talking to ${name}`}
        >
          {/* Always renders a face via the helper — uploaded avatar or the seeded generated face. */}
          <img data-agent-avatar-target src={getAgentAvatarUrl(selected ?? { name })} onError={handleAvatarError(selected ?? { name })} alt={name} className="w-8 h-8 rounded-full object-cover" />
          <ChevronDown className={cn("w-3 h-3 text-muted-foreground group-hover:text-foreground transition-colors group-data-[state=open]:text-black", selectorChevron)} />
        </button>
      </PopoverTrigger>
      </ComposerActionTooltip>
      <PopoverContent
        align="start"
        side="top"
        arrow
        // Ignore focus-outside (e.g. the model menu's focus-restore-on-close)
        // so it can't snap us shut; real outside clicks still dismiss.
        onFocusOutside={(e) => e.preventDefault()}
        // Focus the search input on open instead of Radix's default (the first
        // row), so you can type straight away.
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          inputRef.current?.focus();
        }}
        className={cn("w-72 p-0", selectorPanelMotion)}
      >
        {searchBox}
        <div
          className="max-h-72 overflow-y-auto rounded-b-xl"
          onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 0)}
        >
          {agentList}
        </div>
      </PopoverContent>
    </Popover>
  );
}


// ---------------------------------------------------------------------------
// Agent picker panel — the searchable, ranked agent list shared by the hero
// name picker below. (AgentSelector predates this and still inlines its own
// copy; it can adopt this panel later.)
// ---------------------------------------------------------------------------

function AgentPickerPanel({
  agents,
  selectedIndex,
  onSelect,
  usage,
  isMobile,
}: {
  agents: AgentEntry[];
  selectedIndex: number;
  onSelect: (index: number) => void;
  usage: AgentUsageMap;
  isMobile: boolean;
}) {
  const [search, setSearch] = useState("");
  // Whether the list is scrolled away from the top -- drives the search box's
  // lower shadow so it only appears once content slides under it.
  const [scrolled, setScrolled] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const filtered = useMemo(() => {
    const q = search.toLowerCase();
    const matched = agents
      .map((a, i) => ({ agent: a, index: i }))
      .filter(
        ({ agent }) =>
          agentDisplayName(agent).toLowerCase().includes(q) ||
          agentSubtitle(agent).toLowerCase().includes(q) ||
          (agent.profile?.strengths ?? "").toLowerCase().includes(q) ||
          false,
      );
    const order = rankAgentsByUsage(matched.map((m) => m.agent), usage, ["main", "general", "passthrough"]);
    const rank = new Map(order.map((a, i) => [a.id, i]));
    return matched.sort((x, y) => (rank.get(x.agent.id) ?? 0) - (rank.get(y.agent.id) ?? 0));
  }, [agents, search, usage]);

  // Auto-focus the search on open (desktop only -- on mobile it opens the
  // keyboard). The panel only mounts while its popover/drawer is open.
  useEffect(() => {
    if (!isMobile) setTimeout(() => inputRef.current?.focus(), 50);
  }, [isMobile]);

  return (
    <>
      <div className={cn("relative z-10 rounded-t-xl bg-popover transition-shadow", scrolled && "shadow-[0_5px_8px_-4px_rgba(0,0,0,0.18)]")}>
        <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground pointer-events-none" />
        <input
          ref={inputRef}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search agents..."
          className="w-full bg-transparent rounded-t-xl pl-9 pr-3 py-2.5 text-sm text-foreground placeholder:text-muted-foreground outline-none"
        />
      </div>
      <div
        className={cn("overflow-y-auto", !isMobile && "max-h-72 rounded-b-xl")}
        onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 0)}
      >
        <div className="py-1">
          {filtered.map(({ agent, index }) => {
            const aName = agentDisplayName(agent);
            const isSelected = index === selectedIndex;
            const profile = agent.profile;
            return (
              <button
                type="button"
                key={agent.id}
                onClick={() => onSelect(index)}
                className={cn(
                  "w-full flex items-center gap-2 px-2.5 min-h-[3rem] py-1.5 text-left transition-colors",
                  isSelected ? "bg-primary" : "hover:bg-accent",
                )}
              >
                <img src={getAgentAvatarUrl(agent)} onError={handleAvatarError(agent)} alt={aName} className="w-7 h-7 rounded-full object-cover shrink-0" />
                <div className={cn("min-w-0 flex-1 text-[11px] leading-snug line-clamp-2", isSelected ? "text-primary-foreground/70" : "text-muted-foreground")}>
                  <span className={cn("text-[13px] font-medium", isSelected ? "text-primary-foreground" : "text-foreground")}>{aName}</span>
                  {isRemoteAgent(agent) && <><RemoteAgentBadge className="align-middle" />{" "}</>}
                  {isSelected && (
                    <span className="inline-block align-middle mx-1.5 w-1.5 h-1.5 rounded-full bg-white" />
                  )}
                  {" "}
                  {profile ? profile.strengths : agentSubtitle(agent)}
                </div>
              </button>
            );
          })}
          {filtered.length === 0 && (
            <div className="px-3 py-4 text-xs text-muted-foreground text-center">No agents found</div>
          )}
        </div>
      </div>
    </>
  );
}


// ---------------------------------------------------------------------------
// Agent name picker — the underlined, clickable agent name in the home hero
// ("How can {agent} help today?"). Opens the same list as the composer
// selector; at rest it just shows the current agent's name, underlined.
// ---------------------------------------------------------------------------

function AgentNamePicker({
  agents,
  selectedIndex,
  onSelect,
  usage,
  name,
}: {
  agents: AgentEntry[];
  selectedIndex: number;
  onSelect: (index: number) => void;
  usage: AgentUsageMap;
  name: string;
}) {
  const [open, setOpen] = useState(false);
  const isMobile = useIsMobile();
  // Read from the chat's own model context, not the agent record: this
  // component renders inside ChatModelProvider (it is handed to Thread as the
  // welcome message), so it sees the model the composer's picker is set to,
  // where the agent record only carries the configured default and would sit
  // stale after a switch.
  const chatModel = useChatModelOptional();
  const agent = agents[selectedIndex];
  const label =
    passthroughModelLabel(
      agent?.id,
      chatModel?.effectiveModel ?? agent?.model ?? agent?.heartbeat?.model,
    ) ?? name;

  // Solo-agent setups: the name isn't switchable, so render it emphasised but
  // with no affordance to open an empty list.
  if (agents.length <= 1) {
    return <span className="text-foreground">{label}</span>;
  }

  const handleSelect = (index: number) => {
    onSelect(index);
    setOpen(false);
  };

  // The name reads as a link inside the heading: a soft underline that
  // brightens to brand-indigo on hover so it's clearly clickable. It holds that
  // brightened state while the list is open (both the popover and the drawer
  // trigger carry data-state), so the name stays visibly tied to the panel it
  // opened instead of going cold the moment the pointer moves onto the list.
  const trigger = (
    <button
      type="button"
      className="text-foreground underline decoration-2 decoration-foreground/25 underline-offset-[6px] transition-colors hover:text-brand-icon hover:decoration-brand-icon data-[state=open]:text-brand-icon data-[state=open]:decoration-brand-icon focus:outline-none"
      title="Switch agent"
    >
      {label}
    </button>
  );

  if (isMobile) {
    return (
      <Drawer open={open} onOpenChange={setOpen}>
        <DrawerTrigger asChild>{trigger}</DrawerTrigger>
        <DrawerContent>
          <DrawerHeader className="pb-2 text-left">
            <DrawerTitle>Switch agent</DrawerTitle>
            <DrawerDescription>Choose which agent to chat with.</DrawerDescription>
          </DrawerHeader>
          <AgentPickerPanel agents={agents} selectedIndex={selectedIndex} onSelect={handleSelect} usage={usage} isMobile />
        </DrawerContent>
      </Drawer>
    );
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent
        align="center"
        side="bottom"
        arrow
        onOpenAutoFocus={(e) => e.preventDefault()}
        className={cn("w-72 p-0", selectorPanelMotion)}
      >
        <AgentPickerPanel agents={agents} selectedIndex={selectedIndex} onSelect={handleSelect} usage={usage} isMobile={false} />
      </PopoverContent>
    </Popover>
  );
}


// Once the serif display font has loaded in this session, stay ready across
// remounts. The home chat subtree remounts on agent/runtime changes; without a
// sticky flag the title could flash back to the fallback font each time.
let HERO_FONT_READY = false;

// Whether the hero's zoom/bounce entrance has already played this page load, so
// the remount of the chat subtree doesn't replay it.
let HERO_INTRO_DONE = false;

/**
 * True once the hero's display face is genuinely loaded, so the hero can stay
 * hidden until then and fade in without a fallback-font flash/reflow.
 *
 * Newsreader loads with `display=swap`, which paints a fallback and then swaps
 * -- a visible reflow at 2.8rem, and a serif swapping in over a fallback serif
 * moves every word. This gate is what turns that into a clean fade, so it stays
 * even though the face is no longer loaded with `display=block`.
 *
 * We poll `fonts.load()` until it returns a non-empty face set rather than
 * trusting `fonts.check()`: `check()` reports "true" when the @font-face is not
 * yet registered (the Google Fonts stylesheet still parsing), which is exactly
 * what let the fallback flash in. `load()` only returns faces once the real
 * face is registered AND loaded. Fails open after ~2.4s so the title can never
 * stay hidden (e.g. fonts blocked offline).
 */
function useHeroFontReady(): boolean {
  const [ready, setReady] = useState(HERO_FONT_READY);
  useEffect(() => {
    if (ready) return;
    const fonts = typeof document !== "undefined" ? document.fonts : undefined;
    if (!fonts) {
      HERO_FONT_READY = true;
      setReady(true);
      return;
    }
    let cancelled = false;
    let tries = 0;
    const finish = () => {
      HERO_FONT_READY = true;
      if (!cancelled) setReady(true);
    };
    const attempt = () => {
      fonts
        .load('400 1em "Newsreader"')
        .then((faces) => {
          if (cancelled) return;
          if (faces.length > 0 || ++tries > 60) {
            finish();
          } else {
            // @font-face not registered yet (CSS still loading) — retry shortly.
            window.setTimeout(attempt, 40);
          }
        })
        .catch(finish);
    };
    attempt();
    return () => {
      cancelled = true;
    };
  }, [ready]);
  return ready;
}


// ---------------------------------------------------------------------------
// Dashboard
// ---------------------------------------------------------------------------

export default function Dashboard() {
  const { data: agentsData, loading: agentsLoading, error: agentsError } = useAgentsMonitor();
  const allAgents = useMemo(() => agentsData?.agents ?? [], [agentsData?.agents]);
  const { agents: projectAgents, ready: projectAgentsReady } = useProjectScopedAgentsState(allAgents);
  const rawAgents = useMemo(
    () => filterChatCapableAgents(projectAgents),
    [projectAgents],
  );
  const [selectedIndex, setSelectedIndex] = useState(0);
  const navigate = useNavigate();
  const location = useLocation();
  const {
    enabled: projectsEnabled,
    projects,
    allProjects,
    lastProjectId,
    selectedProject,
    setSelectedProjectId,
  } = useProject();
  const isMobile = useIsMobile();
  const [searchParams] = useSearchParams();
  const isForgeBootstrap = searchParams.get("forge") === "gallery";
  const flowEditPath = searchParams.get("flowEdit");
  const flowEditWsId = searchParams.get("wsId");
  const flowEditName = searchParams.get("flowName");
  const legacyMessageLink = searchParams.get("msg");
  let entryNavigationTarget: EntryNavigationTarget | null = parseEntryNavigationTarget(searchParams);
  if (legacyMessageLink !== null) {
    entryNavigationTarget = { kind: "gone", reason: "legacy_message_index" };
  }
  const { activeSession, loading: sessionLoading, chatNonce, continueSession, clearSession, resetChat, selectedAgentId, setSelectedAgentId } = useSession();
  // The side panel draws its own header, chat list and pickers around this
  // page, so the parts of it that would duplicate or escape that chrome are
  // rendering decisions keyed on the presentation, never a fork of the chat
  // (private-repo/1p/plans/sidekick/sections/24-side-panel.md).
  const presentation = usePresentation();
  const sidebarProjectScope = useSidebarProjectScope();
  const sidebarAllProjects = resolveSidebarAllProjects({
    projectsEnabled,
    contextAllProjects: allProjects,
    sidebarScopeMode: sidebarProjectScope,
    isSidekick: presentation.sidebar,
  });
  // Cross-device agent usage (recency + frequency), recorded when a chat is
  // actually started. Ranks the quick-switch row + the agent selector.
  const { usage } = useAgentUsage();
  // Hold the hero hidden until its display face is loaded, then fade it
  // in, so the font swap doesn't reflow the heading after first paint.
  const heroFontReady = useHeroFontReady();
  // Play the hero's left-to-right sweep once per page load. The chat subtree
  // can remount as the agent selection settles, so gate on a module flag to
  // stop the sweep replaying on the rebuilt hero.
  const [playHeroIntro, setPlayHeroIntro] = useState(() => !HERO_INTRO_DONE);
  useEffect(() => {
    if (!heroFontReady) return;
    HERO_INTRO_DONE = true;
    // The sweep is 540ms (.hero-sweep, fill both). Once it has played, drop
    // the class: the chat subtree remounts on every agent switch, and a
    // rebuilt h1 carrying hero-sweep starts back behind the mask -- the
    // "welcome vanishes then sweeps in again" beat of the agent-switch flash.
    // After the flip the hero mounts with plain opacity-100, which also lifts
    // the mask off the settled node. 600ms > the animation, so the live node
    // just keeps its finished state.
    if (playHeroIntro) {
      const t = window.setTimeout(() => setPlayHeroIntro(false), 600);
      return () => window.clearTimeout(t);
    }
  }, [heroFontReady, playHeroIntro]);
  const api = useJobsApi();
  const { status: gwStatus } = useGatewayStatus();

  // Freeze trick for chats started from this page mount: when the first
  // user message fires, the URL flips from `/` -> `/chat/<key>` and the
  // renderSessionKey transitions from undefined to the real session key. If
  // `runtimeKey` followed that, CAW would remount mid-send, wipe the optimistic
  // user message, show a ChatSkeleton until chat.history reloads, then surface
  // the persisted user message above the assistant reply. We freeze the React
  // key at its pre-navigate value until the user resets the chat, switches
  // agent, or navigates to a different session.
  //
  // Voice calls reuse the same path: when the orb reports its session,
  // `handleChatStarted` freezes the key and navigates, so the call lands in
  // the chat view exactly like a first text message — and the CAW (which
  // hosts the orb) never remounts mid-call. The runtime inside CAW rebinds
  // to the voice session (CAW's voiceSessionKey state), so the transcript
  // streams into the thread live and the composer keeps targeting the same
  // session after the call ends.
  // State + release timing live in useChatRuntimeKey (unit-tested); the
  // rationale comments moved with them.

  // The /chat/* splat carries one of three shapes, disambiguated purely by
  // structure (so they never collide under the single catch-all route):
  //   ""                       -> brand-new chat (default agent)
  //   "<agent-id>"             -> brand-new chat pre-selected to that agent
  //   "agent/<id>/aa/<uuid>"   -> resume an existing session
  // Session keys are always `agent:<id>:aa:<uuid>` (>=3 segments, first
  // "agent"), so a single segment is unambiguously a new-chat agent id.
  const chatRoute = parseChatRoute(location.pathname);
  const sessionKeyFromPath =
    chatRoute.kind === "session" ? chatRoute.sessionKey : null;
  const routeNewChatAgentId =
    chatRoute.kind === "newChat" ? chatRoute.agentId : null;
  const newChatAgentId = canChatWithAgent(routeNewChatAgentId) ? routeNewChatAgentId : null;
  useEffect(() => {
    if (!routeNewChatAgentId || canChatWithAgent(routeNewChatAgentId)) return;
    navigate(withPresentationSearch("/chat", location.search), { replace: true });
  }, [navigate, routeNewChatAgentId, location.search]);
  // A chat carries its project with it, so opening one moves the whole UI scope
  // to that project rather than showing it under whichever was last selected.
  useAdoptChatProject(sessionKeyFromPath);
  // Hold the last settled blank-chat roster across an in-flight project
  // membership fetch so switching project from the new-chat line never
  // unmounts ChatArtifactWorkspace or drops attached files.
  const settledBlankChatAgentsRef = useRef<typeof rawAgents | null>(null);
  if (sessionKeyFromPath || agentsLoading) {
    settledBlankChatAgentsRef.current = null;
  } else if (projectAgentsReady) {
    settledBlankChatAgentsRef.current = rawAgents;
  }
  const agents =
    !sessionKeyFromPath && !projectAgentsReady && settledBlankChatAgentsRef.current
      ? settledBlankChatAgentsRef.current
      : rawAgents;

  const [projectLineSwitchKey, setProjectLineSwitchKey] = useState(0);
  const [pinnedBlankChatAgent, setPinnedBlankChatAgent] = useState<{
    agentId: string;
    projectId: string;
  } | null>(null);
  const pinnedBaselineSidebarAgentRef = useRef<{
    projectId: string;
    agentId: string | null;
  } | null>(null);
  const liveComposerDraftRef = useRef<(() => BlankChatDraftSnapshot) | null>(null);
  const blankChatDraftCarryOverRef = useRef<BlankChatDraftSnapshot | null>(null);
  const pendingProjectLineSwitchRef = useRef<{
    targetProjectId: string;
    fromAgentId: string;
    snapshot: BlankChatDraftSnapshot | null;
  } | null>(null);

  let activePinnedAgentId: string | null = null;
  if (
    pinnedBlankChatAgent &&
    !sessionKeyFromPath &&
    !newChatAgentId &&
    !activeSession?.agentId &&
    lastProjectId === pinnedBlankChatAgent.projectId
  ) {
    const baseline = pinnedBaselineSidebarAgentRef.current;
    if (!baseline || baseline.projectId !== pinnedBlankChatAgent.projectId) {
      pinnedBaselineSidebarAgentRef.current = {
        projectId: pinnedBlankChatAgent.projectId,
        agentId: selectedAgentId,
      };
      activePinnedAgentId = pinnedBlankChatAgent.agentId;
    } else if (baseline.agentId === selectedAgentId) {
      activePinnedAgentId = pinnedBlankChatAgent.agentId;
    }
  }
  const openedChatLoadClockRef = useRef({
    key: sessionKeyFromPath,
    startedAt: Date.now(),
  });
  if (openedChatLoadClockRef.current.key !== sessionKeyFromPath) {
    openedChatLoadClockRef.current = {
      key: sessionKeyFromPath,
      startedAt: Date.now(),
    };
  }
  const openedChatLoadingStartedAt = sessionKeyFromPath
    ? openedChatLoadClockRef.current.startedAt
    : undefined;

  // Always start with a blank chat unless arriving via /chat/... deep link
  useEffect(() => {
    if (!sessionKeyFromPath) clearSession();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Pick up session key from /chat/... URL and load it
  const sessionConsumedRef = useRef<string | null>(null);
  const newChatAgentConsumedRef = useRef<string | null>(null);

  // The agent we INTEND to be selected, by id. selectedIndex is positional,
  // and the agents array can re-order between monitor refreshes (recency
  // ranking) -- without this pin, "main" visibly flicks to whatever agent
  // lands on the old index (live hit: new chat briefly showed main, then
  // snapped to coordinator). Every explicit selection records the id here;
  // the effect below re-aligns the index whenever the list moves under it.
  const intendedAgentIdRef = useRef<string | null>(null);
  useEffect(() => {
    const intended = intendedAgentIdRef.current;
    if (!intended || agents.length === 0) return;
    if (agents[selectedIndex]?.id === intended) return;
    const idx = agents.findIndex((a) => a.id === intended);
    if (idx >= 0) setSelectedIndex(idx);
  }, [agents, selectedIndex]);

  useEffect(() => {
    if (!sessionKeyFromPath) {
      sessionConsumedRef.current = null;
      return;
    }
    if (agents.length === 0) return;
    if (sessionConsumedRef.current === sessionKeyFromPath) return;
    sessionConsumedRef.current = sessionKeyFromPath;

    // A newly opened chat updates a specific sidebar scope once. A later
    // manual picker choice must remain authoritative while this chat stays
    // open, and the intentional all-agents scope is never replaced.
    const agentId = parseAgentIdFromKey(sessionKeyFromPath);
    if (agentId) {
      intendedAgentIdRef.current = agentId;
      const idx = agents.findIndex((a) => a.id === agentId);
      if (idx >= 0) setSelectedIndex(idx);
      const nextSidebarAgentId = sidebarAgentSelectionAfterChatOpen(selectedAgentId, agentId);
      if (nextSidebarAgentId !== selectedAgentId) {
        setSelectedAgentId(nextSidebarAgentId);
      }
    }

    // Skip continueSession for brand-new Forge/flow-edit sessions. These
    // have no server-side history yet, and calling continueSession would
    // reset initialMessages and wipe any in-progress conversation.
    if (!isForgeBootstrap && !flowEditPath) {
      void continueSession(sessionKeyFromPath);
    }
  }, [
    sessionKeyFromPath,
    agents,
    continueSession,
    isForgeBootstrap,
    flowEditPath,
    selectedAgentId,
    setSelectedAgentId,
  ]);

  // /chat/<agent-id> -- pre-select that agent for a brand-new (blank) chat.
  // No continueSession: there's no session to resume, just a chosen agent.
  useEffect(() => {
    if (!newChatAgentId) {
      newChatAgentConsumedRef.current = null;
      return;
    }
    if (agents.length === 0 || newChatAgentConsumedRef.current === newChatAgentId) return;
    newChatAgentConsumedRef.current = newChatAgentId;
    // Select FIRST, canonicalise after: /chat/main must still move the
    // composer onto main (the Sidebar's agent picker deep-links main this
    // way); the old early return left the previous agent composing.
    intendedAgentIdRef.current = newChatAgentId;
    const idx = agents.findIndex((a) => a.id === newChatAgentId);
    if (idx >= 0) setSelectedIndex(idx);
    setSelectedAgentId(newChatAgentId);
    // main is the default agent -> canonicalise /chat/main back to bare /chat,
    // keeping the presentation: this is how a Sidekick window opened on the
    // default agent used to lose its compact URL on the first render.
    if (newChatAgentId === "main") {
      navigate(withPresentationSearch("/chat", location.search), { replace: true });
    }
  }, [newChatAgentId, agents, navigate, setSelectedAgentId, location.search]);

  // A blank chat composes for the shared sidebar selection (main when no
  // project-specific selection has been made). Keep the positional picker in
  // sync with that authority; explicit chat/session routes retain their agent.
  useEffect(() => {
    if (agents.length === 0) return;
    if (sessionKeyFromPath || newChatAgentId || activeSession?.agentId) return;
    const defaultAgentId = activePinnedAgentId ?? selectedAgentId ?? "main";
    intendedAgentIdRef.current = defaultAgentId;
    const idx = agents.findIndex((a) => a.id === defaultAgentId);
    if (idx >= 0 && idx !== selectedIndex) setSelectedIndex(idx);
  }, [agents, sessionKeyFromPath, newChatAgentId, activeSession?.agentId, activePinnedAgentId, selectedAgentId, selectedIndex]);


  // Sync dropdown when activeSession changes (e.g. loading a former session)
  useEffect(() => {
    if (!activeSession?.agentId || agents.length === 0) return;
    intendedAgentIdRef.current = activeSession.agentId;
    const idx = agents.findIndex((a) => a.id === activeSession.agentId);
    if (idx >= 0 && idx !== selectedIndex) setSelectedIndex(idx);
  }, [activeSession?.agentId, agents, selectedIndex]);

  // Resolve the composed-for agent at RENDER time (not via a post-render
  // effect), so the chat subtree mounts ONCE on the right agent instead of
  // first on the runtime's first-listed agent (often the coordinator) and then
  // remounting onto main. That double-mount created a throwaway coordinator
  // session and flashed "How can coordinator help" before snapping to main.
  //
  // Existing sessions derive from their session route. A new-chat URL is the
  // explicit route intent; otherwise the shared sidebar selector is the
  // authority. The ref and positional index are alignment fallbacks only.
  const safeIndex = (() => {
    if (agents.length === 0) return -1;
    // Resolve the agent BY ID, never by the positional `selectedIndex`. The
    // agents array reorders between monitor refreshes (recency ranking), so a
    // stale positional index briefly points at the WRONG agent for one render
    // -- the live "coordinator flash": main -> coordinator -> main as the list
    // reorders under us, flipping the runtime key and remounting the chat
    // subtree. Derive by explicit route / active session / shared selection;
    // the positional index is only a last resort when the id can't be found.
    // A new-chat URL is the FRESHEST intent and must beat the ref: the
    // sidebar's agent picker (and "New chat" with a scoped agent) navigates
    // /chat/<agent-id> while the ref only catches up in the post-paint
    // effect. Preferring the stale ref painted one full frame of the OLD
    // agent's welcome before the remount -- the agent-switch flash. Every
    // new-chat picker also updates the shared selector and URL in one action.
    // (newChatAgentId is null on session paths, so the order is safe.)
    const targetId = newChatAgentId ?? (sessionKeyFromPath
      ? parseAgentIdFromKey(sessionKeyFromPath)
      : activeSession?.agentId ?? activePinnedAgentId ?? selectedAgentId ?? intendedAgentIdRef.current ?? "main");
    const idx = targetId ? agents.findIndex((a) => a.id === targetId) : -1;
    if (idx >= 0) return idx;
    // A read-only transcript scope such as Engram belongs to the shared
    // sidebar selector but can never become the blank chat's send target.
    if (!canChatWithAgent(targetId)) {
      const mainIndex = agents.findIndex((agent) => agent.id === "main");
      if (mainIndex >= 0) return mainIndex;
    }
    if (activePinnedAgentId && targetId === activePinnedAgentId) {
      return resolveBlankChatAgentIndexAfterProjectSwitch(agents, activePinnedAgentId);
    }
    return Math.min(selectedIndex, agents.length - 1);
  })();
  const scopedSelected = safeIndex >= 0 ? agents[safeIndex] : undefined;
  // /chat/<agent-id> names its agent: a blank chat there is that agent's even
  // when the project scope does not list it, rather than whatever list position
  // the fallback above lands on (usually main).
  const routeAgent = routeAgentOutsideScope({
    routeAgentId: newChatAgentId,
    scopedSelected,
    roster: filterChatCapableAgents(allAgents),
  });
  const selected = routeAgent ?? scopedSelected;
  // When a project-line switch settles onto a fallback agent (because the new
  // project does not list the previous agent on `/` or `/chat`), capture live
  // text and attached files so the remounted composer carries them across.
  const pendingProjectSwitch = pendingProjectLineSwitchRef.current;
  if (
    pendingProjectSwitch &&
    lastProjectId === pendingProjectSwitch.targetProjectId &&
    projectAgentsReady
  ) {
    pendingProjectLineSwitchRef.current = null;
    if (selected && selected.id !== pendingProjectSwitch.fromAgentId) {
      const latestSnap = liveComposerDraftRef.current?.() ?? pendingProjectSwitch.snapshot;
      if (latestSnap && (latestSnap.text.length > 0 || latestSnap.files.length > 0)) {
        blankChatDraftCarryOverRef.current = latestSnap;
      }
    }
  }
  useEffect(() => {
    if (!pinnedBlankChatAgent) return;
    const settledWithoutPinned =
      projectAgentsReady &&
      lastProjectId === pinnedBlankChatAgent.projectId &&
      !agents.some((agent) => agent.id === pinnedBlankChatAgent.agentId);
    if (!activePinnedAgentId || settledWithoutPinned) {
      if (settledWithoutPinned && selected) {
        intendedAgentIdRef.current = selected.id;
        if (safeIndex >= 0 && safeIndex !== selectedIndex) setSelectedIndex(safeIndex);
      }
      pinnedBaselineSidebarAgentRef.current = null;
      setPinnedBlankChatAgent(null);
    }
  }, [
    activePinnedAgentId,
    agents,
    lastProjectId,
    pinnedBlankChatAgent,
    projectAgentsReady,
    safeIndex,
    selected,
    selectedIndex,
  ]);
  const { setPreviewActive } = useSidebarCollapse();
  // When the route held the corner and sidebar expecting tabs (Layout's
  // previewExpected) but the page settles without an agent to draw the chat
  // (agents.list failed, returned empty or the gateway closed), give back the
  // speculative hold so no disabled tabs button stays on screen.
  const chatUnavailable =
    !selected &&
    !agentsLoading &&
    (agentsData !== null ||
      agentsError !== null ||
      gwStatus === "error" ||
      gwStatus === "disconnected");
  useLayoutEffect(() => {
    if (chatUnavailable) setPreviewActive(false);
  }, [chatUnavailable, setPreviewActive]);
  // The pickers list the scoped agents by position; none of them is current
  // while the route's agent is outside that list.
  const pickerIndex = routeAgent ? -1 : safeIndex;
  const name = selected ? agentDisplayName(selected) : "Agent";
  // Passthrough's greeting asks nothing of an agent's character: it names the
  // model and invites you to talk to it. Only the WORDING is decided here --
  // the model's name is resolved inside AgentNamePicker, which renders under
  // ChatModelProvider and so tracks the composer's picker.
  const isPassthrough = selected?.id === PASSTHROUGH_AGENT_ID;
  // Only offered when the instance actually has a passthrough agent; going
  // through handleAgentSelect rather than navigating means the switch is the
  // same one the agent picker performs, freeze and chat reset included.
  const passthroughIndex = agents.findIndex((a) => a.id === PASSTHROUGH_AGENT_ID);
  // Where "Back to agentic" returns to: the agent they were on before trying
  // passthrough, so the trip back is the trip they took. Falls back to the
  // first real agent for a session that opened straight into passthrough.
  const lastAgenticIndexRef = useRef<number | null>(null);
  if (!isPassthrough && selectedIndex >= 0) lastAgenticIndexRef.current = selectedIndex;
  const backToAgenticIndex = lastAgenticIndexRef.current
    ?? agents.findIndex((a) => a.id !== PASSTHROUGH_AGENT_ID);

  // The landing paints once the agent list is known. It used to wait for the
  // usage figures as well, because the quick-switch agent row ranked by them;
  // that row is parked (components/chat-home/parked) and nothing left on the
  // first paint reads usage -- the pickers rank by it only once opened.
  const newChatLandingReady = !agentsLoading && (projectAgentsReady || settledBlankChatAgentsRef.current !== null);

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
  // Freeze semantics and both render-time releases live in the hook.
  const { runtimeKey, startedSessionKey, markChatStarted, clearFreeze } =
    useChatRuntimeKey({ sessionKeyFromPath, renderSessionKey, baseRuntimeKey, chatNonce });

  // Helper: reset chat and clear session from URL
  const handleResetChat = useCallback(() => {
    setPinnedBlankChatAgent(null);
    pinnedBaselineSidebarAgentRef.current = null;
    pendingProjectLineSwitchRef.current = null;
    clearFreeze();
    resetChat();
    // Through the helper like every other move this page makes: a Sidekick window
    // keeps its flag, and the side panel rebases the blank chat onto its own
    // route rather than navigating the web view off the panel.
    navigate(withPresentationSearch("/", location.search), { replace: true });
  }, [clearFreeze, resetChat, navigate, location.search]);

  // When the first message is sent (text or audio), update the URL immediately
  // so the system knows we're on a chat page. Pre-set sessionConsumedRef so the
  // deep-link effect doesn't fire continueSession (which would remount).
  // Also freeze the React key on CAW at its pre-navigate value so the URL flip
  // does not remount the chat subtree (which would wipe the optimistic user
  // message and surface a ChatSkeleton until chat.history reloads).
  const handleChatStarted = useCallback((newSessionKey: string) => {
    sessionConsumedRef.current = newSessionKey;
    markChatStarted(newSessionKey);
    // Usage is recorded centrally in AgentRuntimeProvider's chat-start path, so
    // every surface (homepage, agent detail, agents page) counts -- no record here.
    // Preserve ?forge=gallery across the first-send URL flip: dropping it flips
    // isForgeBootstrap (-> forgeGallery) true->false, whose close-edge effect
    // tears down the forge preview and kills the site-context marker. Real
    // navigate-away (home / normal chat) strips it, so the pane still closes then.
    // A compact window's own parameters come too: this move is the window
    // settling onto the conversation it already had open, not a navigation.
    const forgeQs = isForgeBootstrap ? "?forge=gallery" : "";
    const target = `/chat/${newSessionKey.replaceAll(":", "/")}${forgeQs}`;
    navigate(withPresentationSearch(target, location.search), { replace: true });
  }, [markChatStarted, navigate, isForgeBootstrap, location.search]);

  // Companion to the blank-chat mount effect, for CLIENT-SIDE navigation.
  // Clicking a plain in-app link to a new-chat route (bare `/chat` or
  // `/chat/<agent-id>`) while an existing session is on screen must drop that
  // session and open the fresh chat. The mount effect only fires on first
  // load; the Sidebar's "New chat" bumps chatNonce (handled by the hook); but
  // a raw `<Link to="/chat/dina">` is neither -- it only changes the URL.
  // Without this the stale `activeSession` keeps `renderSessionKey` pinned to
  // the old key (and any in-flight send-freeze keeps the old `runtimeKey`), so
  // CAW never remounts: the URL updates but the chat looks frozen until a
  // manual reload.
  //
  // Fire ONLY on the session -> new-chat transition (previous path was a
  // session key, now it's null). The chat-start URL flip goes the other way
  // (null -> new session key) and must keep its freeze, so tracking the
  // previous value -- not just "is null now" -- is what keeps this from
  // tearing down a chat mid-send.
  const prevSessionPathRef = useRef(sessionKeyFromPath);
  useEffect(() => {
    const prevSessionPath = prevSessionPathRef.current;
    prevSessionPathRef.current = sessionKeyFromPath;
    if (sessionKeyFromPath) return; // on a session route: nothing to reset
    if (!prevSessionPath) return; // already on a new-chat route: no stale session
    // Just left a session for a new-chat route: clear it and release any freeze
    // so the runtime key falls back to the URL's agent and the surface remounts
    // blank. (The /chat/<agent-id> effect below re-selects the agent.)
    if (activeSession) clearSession();
    clearFreeze();
  }, [sessionKeyFromPath, activeSession, clearSession, clearFreeze]);

  // Drive the chat's loading skeleton: we're loading either while the session
  // store fetch is in flight, or while a deep-linked session key hasn't yet
  // resolved to its loaded history (the pre-continueSession frame). Forge /
  // flow-edit sessions never fetch history (they start blank), so they aren't
  // "loading". A session started from this page mount (text send or voice
  // call — `startedSessionKey`) never fetches history either: the runtime is
  // already live on it, so there's nothing to wait for. Once this goes false
  // on an empty thread, the skeleton drops to the quiet empty state instead
  // of reading as a perpetual loader.
  const historyLoading =
    sessionLoading ||
    (!!sessionKeyFromPath &&
      !isForgeBootstrap &&
      !flowEditPath &&
      sessionKeyFromPath !== startedSessionKey &&
      activeSession?.key !== sessionKeyFromPath);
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
  const newChatLandingLoading =
    !sessionKeyFromPath && !isForgeSession && !flowEditTarget && !newChatLandingReady;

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

  // A chat kickoff handed in via router state (e.g. an "open chat" notification
  // click — see chatKickoff.ts). The click lands us on a FRESH session-key path
  // (stable runtime key, so the chat doesn't remount and drop the send); here we
  // turn the carried prompt into an auto-send that fires once on the empty
  // session. `onlyWhenEmpty` makes a reload of the same URL resume rather than
  // re-send. Gated purely on the presence of `kickoff` state — only
  // navigateToChatKickoff sets it, so a normal session open never triggers it.
  // Latched per path, because the effect below strips `kickoff` from history
  // state as soon as it is read. Returning the SAME object afterwards keeps
  // `autoSendMessage` referentially stable: the provider's auto-send effect
  // deps include it, so a changed identity would run the cleanup and clear the
  // armed 150ms timer, silently dropping the very send we are trying to make.
  const latchedKickoffRef = useRef<{
    path: string;
    value: ReturnType<typeof resolveChatKickoffAutoSend>;
  } | null>(null);
  const kickoffAutoSend = useMemo(() => {
    const resolved = resolveChatKickoffAutoSend(location.state as ChatKickoffState | null);
    if (resolved) {
      latchedKickoffRef.current = { path: location.pathname, value: resolved };
      return resolved;
    }
    if (latchedKickoffRef.current?.path === location.pathname) {
      return latchedKickoffRef.current.value;
    }
    return undefined;
  }, [location.state, location.pathname]);

  // Consume the kickoff state once it has been latched. `location.state` is
  // `history.state`, which SURVIVES a reload, and the kickoff URL is already
  // the final session path (chatKickoff pins the session key up front so the
  // chat doesn't remount and drop the send), so nothing ever navigates away to
  // shed it. Left in place, every reload of that URL re-fires the prompt --
  // one extra queue row per reload against a chat that has not started. The
  // older "reloads are clean once the URL flips to the session path" reasoning
  // stopped holding when the kickoff started landing on that path directly.
  // Replace the entry with the same URL minus `kickoff`, keeping any other
  // state a caller put there.
  useEffect(() => {
    const next = consumeChatKickoffState(location.state as ChatKickoffState | null);
    if (next === undefined) return;
    navigate(`${location.pathname}${location.search}${location.hash}`, {
      replace: true,
      state: next,
    });
  }, [location.state, location.pathname, location.search, location.hash, navigate]);

  // First-meeting (welcome) auto-send. A forged agent that shipped a
  // welcome-pek.md gets a fixed session path `agent:<id>:aa:welcome` (the
  // create flow relays it as a plain link). Landing here -- recognised purely by
  // the key suffix, no router state needed -- fires a HIDDEN kickoff so the agent
  // opens its own first meeting (reads its welcome-pek.md and the notes about
  // the operator in its prompt, asks what's missing). onlyWhenEmpty means a
  // reload mid-meeting resumes instead of re-triggering. Generalises the
  // onboarding kickoff (pinned to main) to any agent. See
  // ui/src/lib/welcomeSession.ts.
  const welcomeAutoSend = useMemo(
    () => (isWelcomeSessionKey(sessionKeyFromPath) ? WELCOME_KICKOFF : undefined),
    [sessionKeyFromPath],
  );
  const readOnlyEngramSession = isEngramSession(renderSessionKey ?? "");
  // ACP harness children are a first-class conversation surface: typing sends
  // a prompt turn on the named harness session (the runtime routes by the
  // session key). They only revert to read-only once the session has ENDED --
  // deliberately closed, or a one-shot whose task finished. A dead queue
  // owner is NOT ended (the next prompt revives the session). The liveness
  // signal rides the session-group query this chat already issues (same
  // react-query key as the header controls; refreshed by the existing
  // session-index event subscription) -- no extra RPCs, no polling.
  const acpChatSession = isAcpHarnessSession(renderSessionKey);
  const acpSessionGroup = useSessionGroup(acpChatSession ? (renderSessionKey ?? null) : null);
  const acpEnded =
    acpChatSession && isAcpSessionEnded({ sessionKey: renderSessionKey, group: acpSessionGroup });
  // A harness's own subagent is a helper session only its harness chat runs: no composer, and a notice
  // pointing at that chat. Read from its row (runtime state), on the same cached group query.
  const subagentShaped = Boolean(renderSessionKey?.includes(":subagent:"));
  const subagentGroup = useSessionGroup(subagentShaped ? (renderSessionKey ?? null) : null);
  const harnessSubagent = harnessSubagentOfChat({ sessionKey: renderSessionKey, group: subagentGroup });
  const readOnlyTranscript = readOnlyEngramSession || acpEnded || harnessSubagent !== null;

  // Resolve the agent's named workspace for the right panel
  const [agentWorkspaceId, setAgentWorkspaceId] = useState<string | undefined>();
  useEffect(() => {
    const agentId = selected?.id;
    if (readOnlyTranscript || !agentId || gwStatus !== "connected") { setAgentWorkspaceId(undefined); return; }
    let cancelled = false;
    api.findWorkspace({ agentId, kind: "agent" }).then((workspace) => {
      if (cancelled) return;
      setAgentWorkspaceId(workspace?.id);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [selected?.id, gwStatus, api, readOnlyTranscript]);

  // The side panel opens on the PROJECT's default workspace, not the agent's
  // own. The agent workspace is effectively the root one and is rarely what
  // the operator wants to browse beside a chat -- the project default is the
  // shared place its files actually live. Fall back to the agent workspace
  // when Projects are off, or when a project has no default recorded yet.
  const panelWorkspaceId = selectedProject?.defaultWorkspaceId ?? agentWorkspaceId;

  // When a session is active, derive the agent from the session key (not the dropdown)
  const effectiveAgentId = parseAgentIdFromKey(renderSessionKey ?? "") ?? selected?.id ?? "none";
  // The composer's controls answer for the agent this chat talks to, read from
  // the whole roster, never the project-scoped selection: that can hold another
  // agent, and its scope is stored per browser (#747).
  const chatAgent = resolveChatAgent(allAgents, effectiveAgentId, selected);
  // A harness agent's chat shows the agent's own chip and name; a chat of no harness agent, its harness's mark.
  const harnessAddressee = harnessChatAddressee(renderSessionKey, chatAgent);
  const composerControls = composerControlsForAgent(chatAgent);
  const composerDraftId = chatComposerDraftId({
    // Use the route, not a possibly stale activeSession, as the identity
    // boundary. Blank chats are partitioned by their canonical agent URL and
    // selected project; persisted chats keep their stable session identity.
    sessionKey: sessionKeyFromPath,
    agentId: effectiveAgentId,
    projectId: lastProjectId,
  });

  const handleProjectLineSelect = useCallback((nextProjectId: string) => {
    if (nextProjectId === lastProjectId) return;
    const snapshot = liveComposerDraftRef.current?.() ?? null;
    if (selected) {
      pendingProjectLineSwitchRef.current = {
        targetProjectId: nextProjectId,
        fromAgentId: selected.id,
        snapshot,
      };
    }
    if (!newChatAgentId && selected) {
      pinnedBaselineSidebarAgentRef.current = null;
      setPinnedBlankChatAgent({ agentId: selected.id, projectId: nextProjectId });
    }
    setProjectLineSwitchKey((key) => key + 1);
    // Picking a project on the new-chat line changes only where this chat
    // lands: do not call writeSidebarProjectScope, so the ribbon stays on
    // "All" and the chat list keeps spanning every project.
    setSelectedProjectId(nextProjectId);
  }, [lastProjectId, newChatAgentId, selected, setSelectedProjectId]);

  const showNewChatProjectLine =
    projectsEnabled &&
    projects.length > 1 &&
    sidebarAllProjects &&
    !allProjects &&
    selectedProject !== null &&
    !sessionKeyFromPath &&
    !activeSession &&
    !startedSessionKey &&
    !isForgeSession &&
    !flowEditTarget;

  const handleAgentSelect = (index: number) => {
    setPinnedBlankChatAgent(null);
    pinnedBaselineSidebarAgentRef.current = null;
    pendingProjectLineSwitchRef.current = null;
    const nextAgentId = agents[index]?.id ?? "main";
    intendedAgentIdRef.current = nextAgentId;
    setSelectedIndex(index);
    clearFreeze();
    resetChat(nextAgentId);
    // Preserve flow-edit context: switching agent rewires the session
    // key to the new agent but keeps the flow params + deterministic
    // slug so each (agent, flow) pair gets its own resumable session.
    if (flowEditTarget) {
      const nextAgent = nextAgentId;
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
      const flowTarget = `/chat/${sessionKey.replaceAll(":", "/")}?${params}`;
      navigate(withPresentationSearch(flowTarget, location.search), { replace: true });
      return;
    }
    // Deep-link the chosen agent so the URL reflects who you're composing for
    // (shareable / refresh-stable). main is the default, so it gets the bare
    // /chat rather than the redundant /chat/main.
    navigate(withPresentationSearch(newChatPathForSelection(nextAgentId), location.search), {
      replace: true,
    });
  };

  return (
    // h-full (not `absolute inset-0`) so the page respects main's
    // paddingBottom — otherwise an absolute child fills main's padding-box
    // and the composer ends up underneath the mobile bottom-tab nav. The chat
    // sits on the page tone, so a card in it reads as a white surface lifted
    // off the page (dev-skills/ui-surfaces).
    <div className="h-full w-full flex flex-col bg-background">
      {selected && !newChatLandingLoading ? (
        <ChatArtifactWorkspace
          key={runtimeKey}
          agentName={effectiveAgentId}
          sessionKey={renderSessionKey}
          readOnly={readOnlyTranscript}
          // Engram sleep sessions keep Thread's default notice; ENDED ACP
          // harness children explain themselves and link back to the parent
          // chat (live ACP children get the ordinary composer instead).
          readOnlyNotice={
            harnessSubagent ? (
              <HarnessSubagentNotice
                harness={harnessSubagent.harness}
                parentSessionKey={harnessSubagent.parentSessionKey}
              />
            ) : acpEnded && renderSessionKey ? (
              <AcpEndedNotice sessionKey={renderSessionKey} />
            ) : undefined
          }
          composerDraftId={composerDraftId}
          composerDraftSwitchKey={projectLineSwitchKey}
          composerDraftCarryOverRef={blankChatDraftCarryOverRef}
          composerLiveDraftRef={liveComposerDraftRef}
          composerBelowLeading={
            showNewChatProjectLine && selectedProject ? (
              <NewChatProjectLine
                project={selectedProject}
                projects={projects}
                onSelectProject={handleProjectLineSelect}
              />
            ) : undefined
          }
          // The preview pane does not fit a 460 px panel, so the side panel
          // never shows one beside the chat. A file the chat opens gets a
          // window of its own -- which the companion makes a native viewer
          // window -- and a kind no viewer can show still leaves for the
          // default browser (SIDEBAR.md, "Previews").
          hideRightPanel={presentation.sidebar}
          previewsInWindow={presentation.sidebar}
          // The panel's chat bar carries the info and menu controls itself
          // (SidekickChatBar), so nothing floats over the transcript there
          // (operator, 2026-09-13: "we can move the floating chat info to
          // the header").
          hideChatHeaderControls={presentation.sidebar}
          initialMessages={activeSession && activeSession.key === renderSessionKey ? activeSession.messages : undefined}
          namedWorkspaceId={readOnlyTranscript ? undefined : panelWorkspaceId}
          entryNavigationTarget={entryNavigationTarget}
          forgeGallery={isForgeSession}
          flowEditTarget={flowEditTarget}
          onNewChat={handleResetChat}
          onChatStarted={handleChatStarted}
          // Voice session created → same flow as a first text message: freeze
          // the runtime key (so the URL flip doesn't remount CAW and kill the
          // orb) and navigate into the chat. The runtime inside CAW is already
          // bound to the voice session, so the transcript streams in live and
          // nothing needs to happen at call end — the freeze releases through
          // the normal navigate-away / new-chat / agent-switch paths.
          onVoiceSessionCreated={handleChatStarted}
          autoSendMessage={flowAutoSend ?? welcomeAutoSend ?? kickoffAutoSend}
          hideAttachments={!composerControls.attachments}
          hideSpeakBack={!composerControls.speakBack}
          hideVoiceCall={!composerControls.voiceCall}
          hideVoiceMessage={!composerControls.voiceMessage}
          centerOnEmpty={!sessionKeyFromPath && !isMobile}
          historyLoading={historyLoading}
          historyLoadingStartedAt={openedChatLoadingStartedAt}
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
              // The hero on its own. The quick-switch agent row that sat above
              // it and the rotating tagline beneath it are parked
              // (components/chat-home/parked); the stack keeps its spacing so
              // the hero sits where it did relative to the composer.
              <div className="w-full space-y-10 pb-10 pt-[15vh] md:pt-0">
                <HomeAnnouncementModal />
                {/* Hero: the Player One mark, then the big serif greeting
                    with the current agent's name as a clickable, underlined
                    picker. The mark is drawn inline (PlayerOneInlineMark) so
                    its three bars can draw in as the greeting sweeps in.

                    Sized by height in `em` with the width left to follow, so it
                    tracks the greeting across the breakpoint and through any
                    later change to the type scale rather than needing its own
                    pair of sizes to keep in step. Decorative here -- the
                    sentence already says everything a screen reader needs -- so
                    it is hidden rather than given alt text that would be read
                    out before "How can". */}
                <div className="w-full max-w-[795px] mx-auto px-3 text-center">
                  {/* The landing's notices (a newer platform version, no
                      decision model), one at a time: they show midway between
                      the top of the page and the greeting, through the layer
                      the thread draws there, so the hero never moves for them. */}
                  <HomeNotices />
                  <h1 className={cn(
                    // items-baseline, not items-center: a replaced element's baseline is its
                    // bottom edge, so the mark sits ON the text baseline. Centring
                    // aligned them to the middle of the line box instead, which includes
                    // the descender space and floated them above the letters.
                    "flex items-baseline justify-center gap-2 sm:gap-3",
                    "font-display font-normal tracking-[-0.025em] text-[color-mix(in_srgb,hsl(var(--foreground))_92%,hsl(var(--background)))] text-[1.85rem] leading-[1.06] sm:text-[2.55rem] sm:leading-[1.02]",
                    !heroFontReady ? "opacity-0" : playHeroIntro ? "hero-sweep" : "opacity-100",
                  )}>
                    <PlayerOneInlineMark
                      className="relative top-[1px] h-[0.62em] w-auto shrink-0 select-none"
                      animate={heroFontReady && playHeroIntro}
                    />
                    <span>
                      {isPassthrough ? "Talk to" : "How can"}{" "}
                      <AgentNamePicker
                        agents={agents}
                        selectedIndex={pickerIndex}
                        onSelect={handleAgentSelect}
                        usage={usage}
                        name={name}
                      />
                      {isPassthrough ? null : <>{" "}help today?</>}
                    </span>
                  </h1>
                  {/* Sandboxed or imported: a line saying what kind of agent
                      this is. Outside the h1 so the sweep-in mask does not
                      wipe across it, but held behind the same font gate, or it
                      would sit on its own above an invisible greeting. */}
                  <NewChatAgentNote agent={selected} visible={heroFontReady} />
                </div>
              </div>
            )
          }
          centerFooter={
            // The new-chat page has nothing under the composer but its
            // footnote; a chat being edited or forged shows its history link.
            selected && !isForgeSession && !flowEditTarget ? null : selected && !presentation.sidebar ? (
              // The panel's own list IS this agent's chat history, and /search
              // is not one of the destinations its web view may reach.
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
          composerFootnote={
            selected && !isForgeSession && !flowEditTarget ? (
              // The composer's footnote: the switch to the bare model and back.
              // The composer draws it on the right of the row below itself,
              // beside the line that says who else reads a chat with an
              // imported agent, so the two share a line and wrap together
              // (BelowComposerRow). The Thread passes it on only while the
              // page is centred, where this row used to be placed by hand.
              !isPassthrough && passthroughIndex >= 0 ? (
                <Tooltip delayDuration={150}>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      onClick={() => handleAgentSelect(passthroughIndex)}
                      className="text-xs text-muted-foreground/50 transition-colors hover:text-foreground"
                    >
                      LLM only
                      {/* The asterisk marks this as a footnote to the
                          composer above it: the same box, a different
                          thing on the other end of it. */}
                      <span aria-hidden="true" className="ml-0.5 align-super text-[9px] leading-none">
                        *
                      </span>
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="top" align="end" arrow className="max-w-64">
                    Talk straight to the model, with no agent around it: no
                    tools, no workspace, no memory of your other chats. Just
                    the model and what you type.
                  </TooltipContent>
                </Tooltip>
              ) : isPassthrough && backToAgenticIndex >= 0 ? (
                <Tooltip delayDuration={150}>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      onClick={() => handleAgentSelect(backToAgenticIndex)}
                      className="text-xs text-muted-foreground underline underline-offset-2 transition-colors hover:text-foreground"
                    >
                      Back to agentic
                      {/* No footnote of its own, but its counterpart's
                          superscript grows that line box and lifts the
                          baseline. An invisible one of the same size holds
                          both links on one line, so switching between them
                          does not nudge the text. */}
                      <span aria-hidden="true" className="invisible ml-0.5 align-super text-[9px]">
                        *
                      </span>
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="top" align="end" arrow className="max-w-64">
                    Return to your agent, with its tools, workspace and
                    memory of your other chats.
                  </TooltipContent>
                </Tooltip>
              ) : null
            ) : null
          }
          composerExtra={
            harnessAddressee?.badge && renderSessionKey ? (
              <AcpHarnessBadge sessionKey={renderSessionKey} />
            ) : (
              <AgentSelector agents={agents} selectedIndex={pickerIndex} chatAgent={chatAgent} onSelect={handleAgentSelect} usage={usage} />
            )
          }
          placeholder={composerPlaceholder({
            forge: Boolean(isForgeSession),
            flowEdit: Boolean(flowEditTarget),
            harnessChatName: harnessAddressee?.name ?? null,
            agent: chatAgent,
          })}
        />
      ) : selected ? (
        <ChatPageLoadingState openedChat={false} />
      ) : agentsLoading ? (
        <ChatPageLoadingState
          openedChat={Boolean(sessionKeyFromPath)}
          startedAt={openedChatLoadingStartedAt}
        />
      ) : (
        <div className="flex items-center justify-center flex-1 text-sm text-muted-foreground">
          No agents available
        </div>
      )}
    </div>
  );
}
