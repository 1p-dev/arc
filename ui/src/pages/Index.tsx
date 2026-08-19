import { Search, ChevronDown } from "lucide-react";
import { useState, useRef, useEffect, useMemo, useCallback } from "react";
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
import { Drawer, DrawerTrigger, DrawerContent, DrawerHeader, DrawerTitle, DrawerDescription } from "@/components/ui/drawer";
import { useAgentsMonitor, useSessionGroup } from "@/monitors/hooks";
import { useAgentUsage, rankAgentsByUsage, type AgentUsageMap } from "@/hooks/useAgentUsage";
import { canChatWithAgent, filterChatCapableAgents, isAcpHarnessSession, isEngramSession } from "@/lib/agent-detail-policy";
import {
  acpHarnessAgentLike,
  acpHarnessDisplayName,
  acpHarnessIdFromSessionKey,
  isAcpSessionEnded,
} from "@/lib/acp-harness";
import { useAdoptChatProject } from "@/hooks/useAdoptChatProject";
import { useProjectScopedAgentsState } from "@/hooks/useProjectLinks";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { cn } from "@/lib/utils";
import { selectorTriggerOpen, selectorChevron, selectorPanelMotion } from "@/components/chat/selectorSource";
import { useSession, parseAgentIdFromKey } from "@/contexts/SessionContext";
import { useProject } from "@/contexts/ProjectContext";
import { useJobsApi } from "@/gateway/jobsApi";
import { useGatewayStatus } from "@/gateway/hooks";
import { chatComposerDraftId } from "@/lib/composer-drafts";
import { parseChatRoute } from "@/lib/chat-routes";
import {
  newChatPathForSelection,
  sidebarAgentSelectionAfterChatOpen,
} from "@/lib/sidebar-agent-scope";
import type { AgentEntry } from "@/monitors/agents";
import { ExamplePromptBox } from "@/components/chat-home/ExamplePromptBox";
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
 *  key), so this resolves from cache without extra gateway reads. */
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

/** Static composer badge for ACP coding-harness chats: the harness product
 *  mark + name instead of the embedded-agent picker (you cannot switch a
 *  running harness session to another agent). Static local mapping, no RPCs. */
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

const PHRASES = [
  "All the LLMs you can swing a cat at",
  "The easiest way to take over the world",
  "Raw agent power, tamed and accessible",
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

/** One-line description for an agent card -- prefers the profile blurb. */
function agentCardDescription(agent: AgentEntry): string {
  return (
    agent.profile?.strengths ||
    agent.profile?.description ||
    agent.profile?.domain ||
    agentSubtitle(agent)
  );
}

// ---------------------------------------------------------------------------
// Last-used agents row (above the home tabs)
// ---------------------------------------------------------------------------

const RECENT_VISIBLE = 3; // best-N agents shown in the quick-switch row

// Survives the ChatArtifactWorkspace remount that an agent switch triggers
// (the runtime key changes), so we can bounce in ONLY the card that just
// (re)entered the row and leave the rest sitting still.
let prevVisibleAgentIds: string[] = [];

/**
 * Animate a small avatar clone from a recent-agent card up to the composer's
 * agent avatar, so picking an agent reads as "this one jumped into the chat".
 * Pure DOM + Web Animations API -- there's no animation library in the project.
 * The clone lives inside a fixed, viewport-clipped layer so it can never extend
 * the document and trigger a scrollbar / page jump on mobile.
 */
function flyAvatarToComposer(sourceEl: HTMLElement | null, avatarSrc: string) {
  if (!sourceEl) return;
  const target = document.querySelector<HTMLElement>("[data-agent-avatar-target]");
  if (!target) return;
  const from = sourceEl.getBoundingClientRect();
  const to = target.getBoundingClientRect();
  if (from.width === 0 || to.width === 0) return;

  const layer = document.createElement("div");
  Object.assign(layer.style, {
    position: "fixed",
    inset: "0",
    overflow: "hidden",
    pointerEvents: "none",
    zIndex: "9999",
  } satisfies Partial<CSSStyleDeclaration>);

  const clone = document.createElement("img");
  clone.src = avatarSrc;
  Object.assign(clone.style, {
    position: "absolute",
    left: `${from.left}px`,
    top: `${from.top}px`,
    width: `${from.width}px`,
    height: `${from.height}px`,
    borderRadius: "9999px",
    objectFit: "cover",
    boxShadow: "0 6px 20px -6px rgba(0,0,0,0.35)",
  } satisfies Partial<CSSStyleDeclaration>);
  layer.appendChild(clone);
  document.body.appendChild(layer);

  const dx = to.left + to.width / 2 - (from.left + from.width / 2);
  const dy = to.top + to.height / 2 - (from.top + from.height / 2);
  const endScale = to.width / from.width;

  const anim = clone.animate(
    [
      { transform: "translate(0,0) scale(1)", opacity: 1 },
      { transform: `translate(${dx * 0.5}px, ${dy * 0.5 - 28}px) scale(${(1 + endScale) / 2})`, opacity: 1, offset: 0.55 },
      { transform: `translate(${dx}px, ${dy}px) scale(${endScale})`, opacity: 0.15 },
    ],
    { duration: 540, easing: "cubic-bezier(0.34, 1.3, 0.64, 1)" },
  );
  const cleanup = () => layer.remove();
  anim.onfinish = cleanup;
  anim.oncancel = cleanup;
}

/**
 * A short horizontal strip of the best recently-used agents, shown above the
 * ChatHomeTabs on the new-chat empty state. Each card (avatar + name +
 * description) re-points the composer at that agent when clicked, with the
 * picked avatar flying up to the composer and its replacement bouncing in.
 * The container reserves its height so the row never pushes the rest of the
 * empty state around as cards swap. Only the freshly-(re)entered card animates
 * in; the cards that were already shown stay put.
 */
function LastUsedAgentsRow({
  recent,
  onPick,
}: {
  recent: AgentEntry[];
  onPick: (agent: AgentEntry, sourceEl: HTMLElement | null) => void;
}) {
  // After each render, remember what's currently shown so the NEXT mount (an
  // agent switch remounts this subtree) can tell which card is freshly entered.
  useEffect(() => {
    prevVisibleAgentIds = recent.map((a) => a.id);
  });

  // Zoom + bounce a card in on mount, but only if it wasn't already on screen
  // before this render pass. Driven by the Web Animations API rather than a
  // Tailwind keyframe so it's reliable without a dev-server restart, and so it
  // works across the ChatArtifactWorkspace remount that a switch forces. Stable
  // ref => fires once per card mount (surviving cards don't re-animate).
  const bounceIn = useCallback((el: HTMLButtonElement | null) => {
    if (!el) return;
    const id = el.dataset.agentId || "";
    if (prevVisibleAgentIds.includes(id)) return; // already shown -> stay still
    el.animate(
      [
        { opacity: 0, transform: "scale(0.3)" },
        { opacity: 1, transform: "scale(1.12)", offset: 0.55 },
        { transform: "scale(0.96)", offset: 0.78 },
        { opacity: 1, transform: "scale(1)" },
      ],
      { duration: 420, easing: "ease-out" },
    );
  }, []);

  return (
    <div className="w-full max-w-[795px] mx-auto px-3 min-h-[56px] flex items-center">
      <div className="flex gap-2 w-full">
        {recent.map((agent) => {
          const aName = agentDisplayName(agent);
          return (
            <button
              key={agent.id}
              ref={bounceIn}
              data-agent-id={agent.id}
              type="button"
              onClick={(e) => onPick(agent, e.currentTarget.querySelector("img"))}
              title={`Chat with ${aName}`}
              className="flex items-center gap-2.5 flex-1 min-w-0 rounded-xl border border-border bg-card px-3 py-2 text-left transition-colors hover:border-brand-icon/40"
            >
              <img
                src={getAgentAvatarUrl(agent)}
                onError={handleAvatarError(agent)}
                alt={aName}
                className="w-9 h-9 rounded-full object-cover shrink-0"
              />
              <div className="min-w-0">
                <div className="text-[13px] font-semibold text-foreground truncate">{aName}</div>
                <div className="text-[11px] text-muted-foreground truncate">{agentCardDescription(agent)}</div>
              </div>
            </button>
          );
        })}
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
  usage,
}: {
  agents: AgentEntry[];
  selectedIndex: number;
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

  const selected = agents[selectedIndex];
  const color = agentColor(selectedIndex);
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
        const isSelected = index === selectedIndex;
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
              isSelected ? "bg-[hsl(var(--brand-950))]" : "hover:bg-accent",
            )}
          >
            <img src={getAgentAvatarUrl(agent)} onError={handleAvatarError(agent)} alt={aName} className="w-7 h-7 rounded-full object-cover shrink-0" />
            <div className={cn("min-w-0 flex-1 text-[11px] leading-snug line-clamp-2", isSelected ? "text-white/70" : "text-muted-foreground")}>
              <span className={cn("text-[13px] font-medium", isSelected ? "text-white" : "text-foreground")}>{aName}</span>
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
        <DrawerTrigger asChild>
          <button
            type="button"
            className="flex min-h-11 shrink-0 items-center gap-1.5 rounded-full bg-muted/60 p-1 transition-colors hover:bg-accent min-[500px]:pr-2.5"
            title={`Talking to ${name}`}
          >
            <img data-agent-avatar-target src={getAgentAvatarUrl(selected ?? { name })} onError={handleAvatarError(selected ?? { name })} alt={name} className="h-9 w-9 rounded-full object-cover" />
            <span className="hidden max-w-[84px] truncate text-xs font-normal text-foreground min-[500px]:inline">{name}</span>
            <ChevronDown className="hidden h-5 w-5 shrink-0 text-muted-foreground min-[500px]:block" />
          </button>
        </DrawerTrigger>
        <DrawerContent className="max-h-[85vh]">
          <DrawerHeader className="pb-2 text-left">
            <DrawerTitle>Switch agent</DrawerTitle>
            <DrawerDescription>Choose which agent to chat with.</DrawerDescription>
          </DrawerHeader>
          {searchBox}
          <div
            className="overflow-y-auto pb-[env(safe-area-inset-bottom)]"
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
          title={`Talking to ${name}`}
        >
          {/* Always renders a face via the helper — uploaded avatar or DiceBear seeded fallback. */}
          <img data-agent-avatar-target src={getAgentAvatarUrl(selected ?? { name })} onError={handleAvatarError(selected ?? { name })} alt={name} className="w-8 h-8 rounded-full object-cover" />
          <ChevronDown className={cn("w-3 h-3 text-muted-foreground group-hover:text-foreground transition-colors group-data-[state=open]:text-black", selectorChevron)} />
        </button>
      </PopoverTrigger>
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
        className={cn("overflow-y-auto", isMobile ? "pb-[env(safe-area-inset-bottom)]" : "max-h-72 rounded-b-xl")}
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
                  isSelected ? "bg-[hsl(var(--brand-950))]" : "hover:bg-accent",
                )}
              >
                <img src={getAgentAvatarUrl(agent)} onError={handleAvatarError(agent)} alt={aName} className="w-7 h-7 rounded-full object-cover shrink-0" />
                <div className={cn("min-w-0 flex-1 text-[11px] leading-snug line-clamp-2", isSelected ? "text-white/70" : "text-muted-foreground")}>
                  <span className={cn("text-[13px] font-medium", isSelected ? "text-white" : "text-foreground")}>{aName}</span>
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

  // Solo-agent setups: the name isn't switchable, so render it emphasised but
  // with no affordance to open an empty list.
  if (agents.length <= 1) {
    return <span className="text-foreground">{name}</span>;
  }

  const handleSelect = (index: number) => {
    onSelect(index);
    setOpen(false);
  };

  // The name reads as a link inside the serif heading: a soft underline that
  // brightens to brand-indigo on hover so it's clearly clickable.
  const trigger = (
    <button
      type="button"
      className="text-foreground underline decoration-2 decoration-foreground/25 underline-offset-[6px] transition-colors hover:text-brand-icon hover:decoration-brand-icon focus:outline-none"
      title="Switch agent"
    >
      {name}
    </button>
  );

  if (isMobile) {
    return (
      <Drawer open={open} onOpenChange={setOpen}>
        <DrawerTrigger asChild>{trigger}</DrawerTrigger>
        <DrawerContent className="max-h-[85vh]">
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
let SERIF_READY = false;

// Whether the hero's zoom/bounce entrance has already played this page load, so
// the remount of the chat subtree doesn't replay it.
let HERO_INTRO_DONE = false;

/**
 * True once Instrument Serif is genuinely loaded, so the hero can stay hidden
 * until then and fade in without a fallback-font flash/reflow.
 *
 * We poll `fonts.load()` until it returns a non-empty face set rather than
 * trusting `fonts.check()`: `check()` reports "true" when the @font-face is not
 * yet registered (the Google Fonts stylesheet still parsing), which is exactly
 * what let the fallback flash in. `load()` only returns faces once the real
 * face is registered AND loaded. Fails open after ~2.4s so the title can never
 * stay hidden (e.g. fonts blocked offline).
 */
function useSerifReady(): boolean {
  const [ready, setReady] = useState(SERIF_READY);
  useEffect(() => {
    if (ready) return;
    const fonts = typeof document !== "undefined" ? document.fonts : undefined;
    if (!fonts) {
      SERIF_READY = true;
      setReady(true);
      return;
    }
    let cancelled = false;
    let tries = 0;
    const finish = () => {
      SERIF_READY = true;
      if (!cancelled) setReady(true);
    };
    const attempt = () => {
      fonts
        .load('1em "Instrument Serif"')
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
  const { data: agentsData, loading: agentsLoading } = useAgentsMonitor();
  const allAgents = useMemo(() => agentsData?.agents ?? [], [agentsData?.agents]);
  const { agents: projectAgents, ready: projectAgentsReady } = useProjectScopedAgentsState(allAgents);
  const agents = useMemo(
    () => filterChatCapableAgents(projectAgents),
    [projectAgents],
  );
  const [selectedIndex, setSelectedIndex] = useState(0);
  const navigate = useNavigate();
  const location = useLocation();
  const { lastProjectId, selectedProject } = useProject();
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
  // Cross-device agent usage (recency + frequency), recorded when a chat is
  // actually started. Ranks the quick-switch row + the agent selector.
  const { usage, ready: agentUsageReady } = useAgentUsage();
  // Hold the serif hero hidden until Instrument Serif is loaded, then fade it
  // in, so the font swap doesn't reflow the heading after first paint.
  const serifReady = useSerifReady();
  // Play the hero's zoom/bounce entrance once per page load. The chat subtree
  // can remount as the agent selection settles, so gate on a module flag to
  // stop the bounce replaying on the rebuilt hero.
  const [playHeroIntro, setPlayHeroIntro] = useState(() => !HERO_INTRO_DONE);
  useEffect(() => {
    if (!serifReady) return;
    HERO_INTRO_DONE = true;
    // The entrance is 500ms (animate-hero-pop, fill both). Once it has played,
    // drop the class: the chat subtree remounts on every agent switch, and a
    // rebuilt h1 carrying animate-hero-pop starts back at opacity 0 -- the
    // "welcome vanishes then fades in again" beat of the agent-switch flash.
    // After the flip the hero mounts with plain opacity-100. 600ms > the
    // animation, so the live node just keeps its settled state.
    if (playHeroIntro) {
      const t = window.setTimeout(() => setPlayHeroIntro(false), 600);
      return () => window.clearTimeout(t);
    }
  }, [serifReady, playHeroIntro]);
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
    navigate("/chat", { replace: true });
  }, [navigate, routeNewChatAgentId]);
  // A chat carries its project with it, so opening one moves the whole UI scope
  // to that project rather than showing it under whichever was last selected.
  useAdoptChatProject(sessionKeyFromPath);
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
    // main is the default agent -> canonicalise /chat/main back to bare /chat.
    if (newChatAgentId === "main") navigate("/chat", { replace: true });
  }, [newChatAgentId, agents, navigate, setSelectedAgentId]);

  // A blank chat composes for the shared sidebar selection (main when no
  // project-specific selection has been made). Keep the positional picker in
  // sync with that authority; explicit chat/session routes retain their agent.
  useEffect(() => {
    if (agents.length === 0) return;
    if (sessionKeyFromPath || newChatAgentId || activeSession?.agentId) return;
    const defaultAgentId = selectedAgentId ?? "main";
    intendedAgentIdRef.current = defaultAgentId;
    const idx = agents.findIndex((a) => a.id === defaultAgentId);
    if (idx >= 0 && idx !== selectedIndex) setSelectedIndex(idx);
  }, [agents, sessionKeyFromPath, newChatAgentId, activeSession?.agentId, selectedAgentId, selectedIndex]);


  // Sync dropdown when activeSession changes (e.g. loading a former session)
  useEffect(() => {
    if (!activeSession?.agentId || agents.length === 0) return;
    intendedAgentIdRef.current = activeSession.agentId;
    const idx = agents.findIndex((a) => a.id === activeSession.agentId);
    if (idx >= 0 && idx !== selectedIndex) setSelectedIndex(idx);
  }, [activeSession?.agentId, agents, selectedIndex]);

  // Resolve the composed-for agent at RENDER time (not via a post-render
  // effect), so the chat subtree mounts ONCE on the right agent instead of
  // first on the gateway's first-listed agent (often the coordinator) and then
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
      : activeSession?.agentId ?? selectedAgentId ?? intendedAgentIdRef.current ?? "main");
    const idx = targetId ? agents.findIndex((a) => a.id === targetId) : -1;
    if (idx >= 0) return idx;
    // A read-only transcript scope such as Engram belongs to the shared
    // sidebar selector but can never become the blank chat's send target.
    if (!canChatWithAgent(targetId)) {
      const mainIndex = agents.findIndex((agent) => agent.id === "main");
      if (mainIndex >= 0) return mainIndex;
    }
    return Math.min(selectedIndex, agents.length - 1);
  })();
  const selected = safeIndex >= 0 ? agents[safeIndex] : undefined;
  const name = selected ? agentDisplayName(selected) : "Agent";

  // Quick-switch row: the best agents by usage (main pinned first), minus the
  // current agent -- so the one you're on is the one that "jumped" into the
  // composer and the next-best pops into the row.
  const recentAgents = useMemo(() => {
    // Before any usage builds up, lead the row with the standard trio.
    return rankAgentsByUsage(agents, usage, ["main", "general", "passthrough"])
      .filter((a) => a.id !== selected?.id)
      .slice(0, RECENT_VISIBLE);
  }, [agents, usage, selected?.id]);
  const newChatAgentRowReady = !agentsLoading && projectAgentsReady && agentUsageReady;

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
    clearFreeze();
    resetChat();
    navigate("/", { replace: true });
  }, [clearFreeze, resetChat, navigate]);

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
    const forgeQs = isForgeBootstrap ? "?forge=gallery" : "";
    navigate(`/chat/${newSessionKey.replaceAll(":", "/")}${forgeQs}`, { replace: true });
  }, [markChatStarted, navigate, isForgeBootstrap]);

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
    !sessionKeyFromPath && !isForgeSession && !flowEditTarget && !newChatAgentRowReady;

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
  // opens its own first meeting (reads welcome-pek.md + USER.md, asks what's
  // missing). onlyWhenEmpty means a reload mid-meeting resumes instead of
  // re-triggering. Generalises the onboarding kickoff (pinned to main) to any
  // agent. See ui/src/lib/welcomeSession.ts.
  const welcomeAutoSend = useMemo(
    () => (isWelcomeSessionKey(sessionKeyFromPath) ? WELCOME_KICKOFF : undefined),
    [sessionKeyFromPath],
  );
  const readOnlyEngramSession = isEngramSession(renderSessionKey ?? "");
  // ACP harness children are a first-class conversation surface: typing sends
  // a prompt turn on the named harness session (the gateway routes by the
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
  const readOnlyTranscript = readOnlyEngramSession || acpEnded;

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
  const composerDraftId = chatComposerDraftId({
    // Use the route, not a possibly stale activeSession, as the identity
    // boundary. Blank chats are partitioned by their canonical agent URL and
    // selected project; persisted chats keep their stable session identity.
    sessionKey: sessionKeyFromPath,
    agentId: effectiveAgentId,
    projectId: lastProjectId,
  });

  const handleAgentSelect = (index: number) => {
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
      navigate(`/chat/${sessionKey.replaceAll(":", "/")}?${params}`, { replace: true });
      return;
    }
    // Deep-link the chosen agent so the URL reflects who you're composing for
    // (shareable / refresh-stable). main is the default, so it gets the bare
    // /chat rather than the redundant /chat/main.
    navigate(newChatPathForSelection(nextAgentId), { replace: true });
  };

  return (
    // h-full (not `absolute inset-0`) so the page respects main's
    // paddingBottom — otherwise an absolute child fills main's padding-box
    // and the composer ends up underneath the mobile bottom-tab nav.
    <div className="h-full w-full flex flex-col">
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
            acpEnded && renderSessionKey
              ? <AcpEndedNotice sessionKey={renderSessionKey} />
              : undefined
          }
          composerDraftId={composerDraftId}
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
              // Equidistant stack: every block (cards, tabs, phrase) and the gap
              // down to the composer share the same spacing. The generous value
              // also lifts the cards up the vertically-centred page.
              <div className="w-full space-y-10 pb-10 pt-[15vh] md:pt-0">
                <HomeAnnouncementModal />
                <LastUsedAgentsRow
                  recent={recentAgents}
                  onPick={(agent, sourceEl) => {
                    const idx = agents.findIndex((a) => a.id === agent.id);
                    if (idx < 0) return;
                    // Lift the avatar up to the composer and fade the card out in
                    // place, then commit the switch so the replacement bounces in
                    // once the old card has visibly left.
                    flyAvatarToComposer(sourceEl, getAgentAvatarUrl(agent));
                    const card = sourceEl?.closest("button");
                    card?.animate(
                      [
                        { opacity: 1, transform: "scale(1)" },
                        { opacity: 0, transform: "scale(0.8)" },
                      ],
                      { duration: 110, easing: "ease-in", fill: "forwards" },
                    );
                    window.setTimeout(() => handleAgentSelect(idx), 100);
                  }}
                />
                {/* Hero: big serif greeting with the current agent's name as a
                    clickable, underlined picker; the rotating blurb sits just
                    beneath it (paired). */}
                <div className="space-y-4">
                  <div className="w-full max-w-[795px] mx-auto px-3 text-center">
                    <h1 className={cn(
                      "font-serif font-normal tracking-[-0.01em] text-foreground text-[2.28rem] leading-[1.08] sm:text-[3.2rem] sm:leading-[1.04]",
                      !serifReady ? "opacity-0" : playHeroIntro ? "animate-hero-pop" : "opacity-100",
                    )}>
                      How can{" "}
                      <AgentNamePicker
                        agents={agents}
                        selectedIndex={safeIndex}
                        onSelect={handleAgentSelect}
                        usage={usage}
                        name={name}
                      />{" "}
                      help today?
                    </h1>
                  </div>
                  <div className="w-full max-w-[795px] mx-auto px-3 text-center">
                    <h2 className="text-sm font-medium text-muted-foreground">
                      <RotatingPhrase />
                    </h2>
                  </div>
                </div>
              </div>
            )
          }
          centerFooter={
            selected && !isForgeSession && !flowEditTarget ? (
              /*
               * Empty-state row below the composer: a single "try this" box
               * with an animated wand that rotates through example prompts the
               * gateway serves for this agent (its own example-prompts.md, else
               * main's default). Clicking a prompt drops it into the composer.
               *
               * This slot stays deliberately light: it previously rendered the
               * 3 suggestion cards (and before that `<DashboardHome />`), but a
               * tall centerFooter pushed the COMPOSER above the viewport on tall
               * screens via the "center on empty" math. Dashboard content lives
               * at `/dashboard`; the new-chat surface stays focused.
               */
              <div className="w-full space-y-8 mt-6 mb-4 relative z-30">
                <ExamplePromptBox agentId={effectiveAgentId} />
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
            acpChatSession && renderSessionKey ? (
              <AcpHarnessBadge sessionKey={renderSessionKey} />
            ) : (
              <AgentSelector agents={agents} selectedIndex={safeIndex} onSelect={handleAgentSelect} usage={usage} />
            )
          }
          placeholder={
            isForgeSession
              ? "Write to the forge..."
              : flowEditTarget
                ? "Edit this flow..."
                : acpChatSession && renderSessionKey
                  ? `Message ${acpHarnessDisplayName(acpHarnessIdFromSessionKey(renderSessionKey))}...`
                  : `Ask ${name} something...`
          }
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
