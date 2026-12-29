import { useMemo } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Bot, Cpu, ExternalLink, FolderKanban, HardDrive, Hourglass, Loader2, MemoryStick, MessageSquareText, Pause, Play, RefreshCw, Square } from "lucide-react";
import EmptyState from "@/components/EmptyState";
import PageHeader from "@/components/PageHeader";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import PageShell from "@/components/PageShell";
import { ProjectAvatar } from "@/components/projects/ProjectAvatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useProject } from "@/contexts/ProjectContext";
import {
  type ActiveAgentConversation,
  type ActiveConversationLine,
  type QueueResources,
  type TurnQueueInfo,
  useActiveAgentConversations,
} from "@/hooks/useActiveAgentConversations";
import { CHAT_PREVIEW_SOURCE_LABEL, chatPreview, chatPreviewText } from "@/lib/chat-preview-text";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { lastPlainLine } from "@/lib/plain-line";
import { relativeTime } from "@/lib/relativeTime";
import { useAgentList } from "@/monitors/hooks";
import { isRemoteAgent } from "@/lib/agent-detail-policy";
import { RemoteAgentBadge } from "@/components/agents/RemoteAgentBadge";
import { DEFAULT_PROJECT_ID, DEFAULT_PROJECT_NAME, type Project } from "@/monitors/projects";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { Notice, NoticeText } from "@/components/ui/notice";
const ACTIVE_AGENTS_ASSIST_DEF = defineAssist({
  id: "active-agents",
  title: "Active Agents",
  coverage: {
    level: "partial",
    notes:
      "I can explain the live conversations and help you open the right chat. Stopping an arbitrary run is an operator action on the page.",
  },
  summary:
    "A live view of agents currently replying or working. It starts with the project selected in the header; All projects groups the wider live list by owning project, and the project selector opens one exact project. Each card opens the chat and can stop its active run without deleting the conversation.",
  context:
    "Scope follows the project chosen in the global header, widened by All projects; the agent and sort selectors beside the queue panel narrow it further, all URL-backed. The centre of each card shows the latest durable message and changes to the live assistant reply while it streams. The queue panel, on the same row as those selectors, shows the turn concurrency budget, runs queued for a slot with their positions, why background work is paused (operator pause, critical disk), and a Pause/Resume control for background work — chat turns always keep running.",
  skills: ["ui-active-agents"],
  panel: {
    title: "Active Agents",
    placeholder: "Ask about the agents working now…",
  },
});

/**
 * Who said the line shown on the card. A control event the runtime stored as a
 * user row names its real source (the job, the coordinator), never "You".
 */
function speakerLabel(line: ActiveConversationLine, agentName: string): string {
  if (line.source && line.source !== "author") return CHAT_PREVIEW_SOURCE_LABEL[line.source];
  if (line.role === "user") return "You";
  if (line.role === "assistant") return agentName;
  return "Latest message";
}

/**
 * The durable line for the card: the hook's newest readable line, else the
 * chat's indexed last text read the same way. Null when nothing reads.
 */
function durableLine(conversation: ActiveAgentConversation): ActiveConversationLine | null {
  if (conversation.latestLine?.text.trim()) return conversation.latestLine;
  // The catalogue's `lastText`: the runtime's own preview of the last row.
  const indexed = chatPreview(conversation.session?.lastText, { cardAnswers: true });
  return indexed.text ? { role: "other", text: indexed.text, source: indexed.source } : null;
}

function formatDateTime(value: string | number | null | undefined): string {
  if (value == null) return "Unknown";
  const date = typeof value === "number" ? new Date(value) : new Date(value);
  if (Number.isNaN(date.getTime())) return "Unknown";
  return new Intl.DateTimeFormat(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function formatRunDuration(startedAt: number): string {
  const seconds = Math.max(0, Math.floor((Date.now() - startedAt) / 1_000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  return remainder ? `${hours}h ${remainder}m` : `${hours}h`;
}

function chatPath(sessionKey: string): string {
  return `/chat/${sessionKey.split(":").map(encodeURIComponent).join("/")}`;
}

function projectFallback(projectId: string): Pick<Project, "id" | "name" | "avatar"> | null {
  if (projectId === DEFAULT_PROJECT_ID) {
    return { id: DEFAULT_PROJECT_ID, name: DEFAULT_PROJECT_NAME, avatar: { kind: "default" } };
  }
  return null;
}

function ActiveConversationCard({
  conversation,
  agent,
  stopping,
  onStop,
}: {
  conversation: ActiveAgentConversation;
  agent: ReturnType<typeof useAgentList>[number] | undefined;
  stopping: boolean;
  onStop: () => void;
}) {
  const agentName = agent?.name || conversation.agentId || "Unknown agent";
  const title = conversation.session?.title?.trim() || "Untitled conversation";
  // The last line in plain words, as the Dashboard's "Running now" shows the same chat.
  const liveText = lastPlainLine(chatPreviewText(conversation.liveText));
  const durable = durableLine(conversation);
  const durableText = lastPlainLine(durable?.text);
  const latestText = liveText ?? durableText ?? "Waiting for the next update…";
  const role = liveText
    ? `${agentName} · live`
    : durable && durableText
      ? speakerLabel(durable, agentName)
      : null;
  const updatedAt = conversation.liveUpdatedAt
    ?? (Date.parse(conversation.session?.updatedAt ?? "") || conversation.startedAt);
  const agentLike = agent ?? { id: conversation.agentId, name: agentName };
  const href = chatPath(conversation.sessionKey);

  return (
    <Card className="overflow-hidden transition-[border-color,box-shadow] hover:border-brand-icon/30 hover:shadow-md">
      <div className="grid min-w-0 md:grid-cols-[minmax(0,2.2fr)_minmax(14rem,0.8fr)]">
        <Link
          to={href}
          aria-label={`Open ${title}`}
          className="group grid min-w-0 gap-5 p-5 transition-colors hover:bg-[color-mix(in_srgb,hsl(var(--button-hover))_50%,hsl(var(--card)))] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring md:grid-cols-[minmax(12rem,0.72fr)_minmax(0,1.5fr)] md:p-6"
        >
          <div className="flex min-w-0 items-center gap-4 md:items-start">
            <div className="relative shrink-0">
              <img
                src={getAgentAvatarUrl(agentLike)}
                alt={agentName}
                loading="lazy"
                decoding="async"
                onError={handleAvatarError(agentLike)}
                className="h-16 w-16 rounded-2xl border border-border bg-muted object-cover shadow-sm"
              />
              <span
                aria-hidden="true"
                className="absolute -bottom-1 -right-1 flex h-5 w-5 items-center justify-center rounded-full border-2 border-card bg-[hsl(var(--status-running))]"
              >
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-white [corner-shape:round]" />
              </span>
            </div>
            <div className="min-w-0 pt-0.5">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <div className="truncate text-base font-semibold text-foreground group-hover:text-brand-icon">
                  {agentName}
                </div>
                {/* A running conversation on this page may be running on
                    somebody else's installation. Whoever is deciding whether to
                    stop one should be able to see which. */}
                {isRemoteAgent(agent) && <RemoteAgentBadge />}
              </div>
              <div className="mt-1 truncate text-xs text-muted-foreground">
                {agent?.profile?.description || agent?.profile?.domain || conversation.agentId}
              </div>
              <Badge variant="running" className="mt-2">
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-current [corner-shape:round]" />
                Running
                {conversation.runs.length > 1 ? ` · ${conversation.runs.length} runs` : ""}
              </Badge>
            </div>
          </div>

          {/* A line beside the message, not a box round it. ClearType: the words
              stand on a square, opaque fill in the card's tone (a rounded one
              loses it), which takes the link's hover tone with the link. */}
          <div className="min-w-0 border-t border-[hsl(var(--divider))] bg-card pt-4 transition-colors group-hover:bg-[color-mix(in_srgb,hsl(var(--button-hover))_50%,hsl(var(--card)))] md:border-l md:border-t-0 md:pl-6 md:pt-0">
            <div className="flex min-w-0 items-center gap-2">
              <MessageSquareText className="h-4 w-4 shrink-0 text-brand-icon" />
              <h3 className="truncate text-sm font-semibold text-foreground">{title}</h3>
            </div>
            {role ? (
              <div className="mt-3 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                {liveText ? <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[hsl(var(--status-running))] [corner-shape:round]" /> : null}
                {role}
              </div>
            ) : null}
            <p className={`${role ? "mt-1.5" : "mt-3"} line-clamp-2 min-h-10 text-sm leading-5 text-foreground`}>
              {latestText}
            </p>
          </div>
        </Link>

        <div className="flex min-w-0 flex-col border-t border-border p-5 md:border-l md:border-t-0 md:p-6">
          <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-xs md:grid-cols-1">
            <div>
              <dt className="text-muted-foreground">Run started</dt>
              <dd className="mt-0.5 font-medium tabular-nums text-foreground">
                {formatRunDuration(conversation.startedAt)} ago
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Chat created</dt>
              <dd className="mt-0.5 font-medium text-foreground">
                {formatDateTime(conversation.session?.createdAt || conversation.startedAt)}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Last updated</dt>
              <dd className="mt-0.5 font-medium text-foreground">
                {conversation.liveUpdatedAt ? "Live now" : relativeTime(new Date(updatedAt).toISOString())}
              </dd>
            </div>
          </dl>
          <div className="mt-5 grid grid-cols-2 gap-2 md:mt-auto md:grid-cols-1">
            <Button asChild variant="outline" className="h-11">
              <Link to={href}>
                <ExternalLink />
                Open chat
              </Link>
            </Button>
            <Button
              type="button"
              variant="outline"
              className="h-11 border-destructive/35 text-destructive hover:bg-destructive/10 hover:text-destructive"
              disabled={stopping}
              onClick={onStop}
            >
              {stopping ? <Loader2 className="animate-spin" /> : <Square className="fill-current" />}
              {stopping ? "Stopping…" : "Stop agent"}
            </Button>
          </div>
        </div>
      </div>
    </Card>
  );
}


function agentIdFromSessionKey(sessionKey: string | undefined): string | null {
  if (!sessionKey) return null;
  const parts = sessionKey.split(":");
  return parts[0] === "agent" && parts[1] ? parts[1] : null;
}

function waitedFor(enqueuedAtMs: number): string {
  const seconds = Math.max(0, Math.floor((Date.now() - enqueuedAtMs) / 1_000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function laneLabel(waiter: { lane?: string; class: "interactive" | "background" }): string {
  switch (waiter.lane) {
    case "main":
      return "Chat";
    case "subagent":
      return "Subagent";
    case "engram":
      return "Memory";
    case "cron":
      return "Scheduled";
    default:
      return waiter.class === "interactive" ? "Chat" : "Background";
  }
}


/** Pressure states share one colour language across CPU, memory and disk. */
function pressureTone(state: string | null | undefined): string {
  switch (state) {
    case "critical":
      return "text-destructive";
    case "high":
    case "elevated":
      return "text-[hsl(var(--tone-warning-fg))]";
    default:
      return "text-foreground";
  }
}

function gib(bytes: number | null | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes)) return "?";
  const value = bytes / 1024 ** 3;
  return value >= 10 ? `${Math.round(value)}` : value.toFixed(1);
}

function ResourceStat({
  icon: Icon,
  label,
  value,
  detail,
  tone,
}: {
  icon: typeof Cpu;
  label: string;
  value: string;
  detail?: string;
  tone?: string;
}) {
  return (
    <div className="flex min-w-0 items-center gap-2">
      <Icon aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0">
        <span className="block text-[0.7rem] uppercase tracking-wide text-muted-foreground">{label}</span>
        <span className={`block truncate text-sm font-medium tabular-nums ${tone ?? "text-foreground"}`}>
          {value}
          {detail ? <span className="ml-1 text-xs font-normal text-muted-foreground">{detail}</span> : null}
        </span>
      </span>
    </div>
  );
}

/**
 * The envelope the queue is defending. An operator deciding whether to pause
 * or simply wait needs to see WHY concurrency is capped, so CPU, memory and
 * disk sit beside the slot counts rather than a page away.
 */
function ResourceStrip({ resources, queue }: { resources: QueueResources; queue: TurnQueueInfo }) {
  const cpuThrottled = resources.cpu.throttledPercent;
  const cpuValue = typeof resources.cpu.percent === "number" ? `${Math.round(resources.cpu.percent)}%` : "unknown";
  const cpuDetail = typeof cpuThrottled === "number" && cpuThrottled >= 1
    ? `throttled ${Math.round(cpuThrottled)}%`
    : resources.cpu.cpuLimit
      ? `of ${resources.cpu.cpuLimit} ${resources.cpu.cpuLimit === 1 ? "core" : "cores"}`
      : "no cpu limit";
  const memoryValue = typeof resources.memory.fraction === "number"
    ? `${Math.round(resources.memory.fraction * 100)}%`
    : `${gib(resources.memory.usedBytes)} GiB`;
  const memoryDetail = resources.memory.limitBytes
    ? `${gib(resources.memory.usedBytes)} of ${gib(resources.memory.limitBytes)} GiB`
    : "no memory limit";

  return (
    <div className="mt-3 grid grid-cols-2 gap-x-4 gap-y-3 border-t border-border/60 pt-3 sm:grid-cols-4">
      <ResourceStat
        icon={Hourglass}
        label="Turn slots"
        value={queue.budget === null ? `${queue.executing.total} running` : `${queue.executing.total}/${queue.budget}`}
        detail={queue.waiting.length > 0 ? `${queue.waiting.length} queued` : undefined}
      />
      <ResourceStat
        icon={Cpu}
        label="CPU"
        value={cpuValue}
        detail={cpuDetail}
        tone={pressureTone(resources.cpu.state)}
      />
      <ResourceStat
        icon={MemoryStick}
        label="Memory"
        value={memoryValue}
        detail={memoryDetail}
        tone={pressureTone(resources.state)}
      />
      {resources.disk ? (
        <ResourceStat
          icon={HardDrive}
          label="Disk"
          value={typeof resources.disk.fraction === "number" ? `${Math.round(resources.disk.fraction * 100)}%` : "unknown"}
          detail="used"
          tone={pressureTone(resources.disk.state)}
        />
      ) : null}
    </div>
  );
}

function TurnQueuePanel({
  queue,
  resources,
  agentById,
  pausing,
  onSetPaused,
}: {
  queue: TurnQueueInfo;
  resources: QueueResources | null;
  agentById: Map<string, ReturnType<typeof useAgentList>[number]>;
  pausing: boolean;
  onSetPaused: (paused: boolean) => void;
}) {
  const operatorPaused = queue.holds.some((hold) => hold.key === "operator");
  const systemHolds = queue.holds.filter((hold) => hold.key !== "operator");
  const idle = !queue.backgroundHeld && queue.waiting.length === 0;
  // Nothing worth a panel: no budget on this box, nothing held or queued, and
  // no resource reading to show.
  if (queue.budget === null && idle && !resources) return null;
  const statusLine = queue.backgroundHeld
    ? operatorPaused && systemHolds.length === 0
      ? "Background work is paused by the operator. Chat turns still run."
      : `Background work is paused — ${(systemHolds[0] ?? queue.holds[0]).reason}. Chat turns still run.`
    : queue.budget !== null
      ? `${queue.executing.total} of ${queue.budget} turn slots in use` +
        (queue.waiting.length > 0
          ? ` · ${queue.waiting.length} ${queue.waiting.length === 1 ? "run" : "runs"} queued`
          : "")
      : `${queue.waiting.length} ${queue.waiting.length === 1 ? "run" : "runs"} queued`;

  return (
    <Card
      className={`h-full p-4 ${queue.backgroundHeld ? "border-amber-500/40 bg-amber-500/5" : ""}`}
      data-testid="turn-queue-panel"
    >
      <div className="flex flex-wrap items-center gap-3">
        <span
          className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg ${
            queue.backgroundHeld ? "bg-amber-500/15 text-[hsl(var(--tone-warning-fg))]" : "bg-brand-icon/10 text-brand-icon"
          }`}
        >
          {queue.backgroundHeld ? <Pause className="h-4.5 w-4.5" /> : <Hourglass className="h-4.5 w-4.5" />}
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-foreground">{statusLine}</p>
          <p className="text-xs text-muted-foreground">
            {queue.budget !== null
              ? `Concurrency is capped for this installation's CPU allocation; queued work runs automatically when a slot frees. ${queue.reservedInteractive} slot${queue.reservedInteractive === 1 ? " is" : "s are"} reserved for chat.`
              : "Queued work runs automatically when dispatch resumes."}
          </p>
        </div>
        <Button
          type="button"
          variant={operatorPaused ? "default" : "outline"}
          size="sm"
          className="min-h-8"
          onClick={() => onSetPaused(!operatorPaused)}
          disabled={pausing}
        >
          {operatorPaused ? <Play aria-hidden="true" /> : <Pause aria-hidden="true" />}
          {operatorPaused ? "Resume background work" : "Pause background work"}
        </Button>
      </div>
      {systemHolds.length > 0 && operatorPaused ? (
        <p className="mt-2 text-xs text-[hsl(var(--tone-warning-fg))]">
          Also held by the system: {systemHolds.map((hold) => hold.reason).join("; ")}. Resuming lifts only the operator pause.
        </p>
      ) : null}
      {resources ? <ResourceStrip resources={resources} queue={queue} /> : null}
      {queue.waiting.length > 0 ? (
        <ul className="mt-3 divide-y divide-border/60 border-t border-border/60">
          {queue.waiting.map((waiter) => {
            const agentId = agentIdFromSessionKey(waiter.sessionKey);
            const agent = agentId ? agentById.get(agentId) : undefined;
            const agentName = agent?.name || agentId || "Unknown agent";
            const row = (
              <span className="flex min-w-0 flex-1 items-center gap-3">
                <Badge variant="outline" className="shrink-0 tabular-nums">#{waiter.position}</Badge>
                <span className="truncate text-sm text-foreground">{agentName}</span>
                <Badge variant="secondary" className="shrink-0">{laneLabel(waiter)}</Badge>
                {waiter.priority ? <Badge className="shrink-0">Priority</Badge> : null}
              </span>
            );
            return (
              <li key={`${waiter.runId ?? waiter.sessionKey ?? "waiter"}-${waiter.position}`} className="flex items-center gap-3 py-2">
                {waiter.sessionKey ? (
                  <Link to={chatPath(waiter.sessionKey)} className="flex min-w-0 flex-1 items-center gap-3 hover:opacity-80">
                    {row}
                  </Link>
                ) : (
                  row
                )}
                <span className="shrink-0 text-xs text-muted-foreground">
                  queued {waitedFor(waiter.enqueuedAtMs)}
                </span>
              </li>
            );
          })}
        </ul>
      ) : null}
    </Card>
  );
}

export default function ActiveAgents() {
  useAssistDefinition(ACTIVE_AGENTS_ASSIST_DEF, "page");
  const { ready } = useProject();
  if (!ready) {
    return (
      <PageShell>
        <div role="status" className="flex min-h-64 items-center justify-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-5 w-5 animate-spin" />
          Loading project scope...
        </div>
      </PageShell>
    );
  }
  return <ResolvedActiveAgents />;
}

function ResolvedActiveAgents() {
  const [searchParams, setSearchParams] = useSearchParams();
  const {
    enabled: projectsEnabled,
    projects,
    selectedProject,
    allProjects,
    scopeProjectId,
  } = useProject();
  const agents = useAgentList();
  const {
    conversations,
    queue,
    resources,
    loading,
    error,
    stoppingSessionKey,
    pausingQueue,
    refresh,
    stopConversation,
    setQueuePaused,
  } = useActiveAgentConversations();
  const agentFilter = searchParams.get("agent") || "all";
  const sort = searchParams.get("sort") === "oldest" ? "oldest" : "updated";
  const effectiveAllProjects = !projectsEnabled || allProjects;
  const effectiveProjectId = scopeProjectId ?? null;

  const projectById = useMemo(
    () => new Map(projects.map((project) => [project.id, project])),
    [projects],
  );
  const agentById = useMemo(() => new Map(agents.map((agent) => [agent.id, agent])), [agents]);
  const activeAgentIds = useMemo(
    () => [...new Set(conversations.map((conversation) => conversation.agentId))]
      .sort((a, b) => {
        const aName = agentById.get(a)?.name || a;
        const bName = agentById.get(b)?.name || b;
        return aName.localeCompare(bName);
      }),
    [agentById, conversations],
  );
  const filtered = useMemo(() => {
    const rows = conversations.filter((conversation) => {
      if (effectiveProjectId && conversation.projectId !== effectiveProjectId) return false;
      return agentFilter === "all" || conversation.agentId === agentFilter;
    });
    return rows.sort((a, b) => {
      if (sort === "oldest") return a.startedAt - b.startedAt;
      const aUpdated = a.liveUpdatedAt ?? (Date.parse(a.session?.updatedAt ?? "") || a.startedAt);
      const bUpdated = b.liveUpdatedAt ?? (Date.parse(b.session?.updatedAt ?? "") || b.startedAt);
      return bUpdated - aUpdated;
    });
  }, [agentFilter, conversations, effectiveProjectId, sort]);

  const groups = useMemo(() => {
    const grouped = new Map<string, ActiveAgentConversation[]>();
    for (const conversation of filtered) {
      const rows = grouped.get(conversation.projectId) ?? [];
      rows.push(conversation);
      grouped.set(conversation.projectId, rows);
    }
    return [...grouped.entries()].sort(([a], [b]) => {
      const aName = projectById.get(a)?.name || (a === DEFAULT_PROJECT_ID ? DEFAULT_PROJECT_NAME : "Global");
      const bName = projectById.get(b)?.name || (b === DEFAULT_PROJECT_ID ? DEFAULT_PROJECT_NAME : "Global");
      return aName.localeCompare(bName);
    });
  }, [filtered, projectById]);

  const updateSearch = (key: "agent" | "sort", value: string) => {
    const next = new URLSearchParams(searchParams);
    if ((key === "agent" && value === "all") || (key === "sort" && value === "updated")) {
      next.delete(key);
    } else {
      next.set(key, value);
    }
    setSearchParams(next, { replace: true });
  };

  const selectedProjectName = effectiveProjectId
    ? projectById.get(effectiveProjectId)?.name
      || (effectiveProjectId === DEFAULT_PROJECT_ID ? DEFAULT_PROJECT_NAME : "this project")
    : null;
  const scopeDescription = !projectsEnabled
    ? "Live conversations on this installation."
    : effectiveAllProjects
      ? "Live conversations across all projects."
    : `Live conversations in ${selectedProjectName ?? selectedProject?.name ?? "the selected project"}.`;
  const activeAgentsLead =
    "Conversations your agents are working on right now. This is live work, not chat history.";
  const pageDescription = loading
    ? `${activeAgentsLead} ${scopeDescription} Checking active runs…`
    : `${activeAgentsLead} ${scopeDescription} ${filtered.length} active ${filtered.length === 1 ? "conversation" : "conversations"}.`;

  return (
    <PageShell
      padding="px-[var(--page-gutter)] py-5 sm:py-6"
      // The controls sit in the header's right column rather than on a row of
      // their own above the title, which is the standard page layout.
      pageHeader={
        <PageHeader
          icon={Bot}
          title="Active Agents"
          description={pageDescription}
          titleAction={(
            <AssistExplainButton
              prompt="Explain the Active Agents page: what counts as an active conversation, how it differs from the recent chats in the sidebar, and what stopping one does."
              title="Help with active agents"
            />
          )}
          actions={
            <>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-8"
                onClick={() => void refresh()}
                disabled={loading}
              >
                <RefreshCw aria-hidden="true" className={loading ? "animate-spin" : ""} />
                Refresh
              </Button>
            </>
          }
        />
      }
    >

      {error ? (
        <Notice tone="danger" accent className="mb-5">
          <NoticeText>{error}</NoticeText>
        </Notice>
      ) : null}

      {/* The queue and the filters share one row: both are things you read or
          set before looking at the list, and stacked they pushed the list
          itself below the fold. The filters take a narrow column of their own
          and stack inside it, so they stay legible when the row is tight. */}
      <div className="mb-7 grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_15rem]">
        <div className="min-w-0">
          {queue ? (
            <TurnQueuePanel
              queue={queue}
              resources={resources}
              agentById={agentById}
              pausing={pausingQueue}
              onSetPaused={(paused) => void setQueuePaused(paused)}
            />
          ) : null}
        </div>

        {/* No project selector. Scope is the project chosen in the global
            header, including All projects, the same as every other
            project-aware page; a third way to set it on this one page
            only invited the three disagreeing. A `/by-project/<id>` link still
            scopes exactly, for the deep links that carry a project. */}
        {/* No card: two labelled selects are not an object, and a panel round
            them read as a second thing to look at beside the queue. */}
        <div className="grid gap-3">
          <label className="grid gap-1.5 text-xs font-medium text-muted-foreground">
            Agent
            <Select value={agentFilter} onValueChange={(value) => updateSearch("agent", value)}>
              <SelectTrigger aria-label="Filter by agent">
                <SelectValue placeholder="All agents" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All agents</SelectItem>
                {activeAgentIds.map((agentId) => {
                  const agent = agentById.get(agentId);
                  return (
                    <SelectItem key={agentId} value={agentId}>
                      {agent?.name || agentId}
                    </SelectItem>
                  );
                })}
              </SelectContent>
            </Select>
          </label>
          <label className="grid gap-1.5 text-xs font-medium text-muted-foreground">
            Sort
            <Select value={sort} onValueChange={(value) => updateSearch("sort", value)}>
              <SelectTrigger aria-label="Sort active conversations">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="updated">Latest activity</SelectItem>
                <SelectItem value="oldest">Longest running</SelectItem>
              </SelectContent>
            </Select>
          </label>
        </div>
      </div>

      {loading && conversations.length === 0 ? (
        <div className="flex min-h-64 items-center justify-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-5 w-5 animate-spin" />
          Loading active conversations…
        </div>
      ) : groups.length === 0 ? (
        <Card>
          <EmptyState
            icon={Bot}
            title="No agents are working right now"
            description={effectiveProjectId || agentFilter !== "all"
              ? "Try another selector or choose All projects from the project menu."
              : "Active conversations will appear here as soon as an agent starts replying."}
          />
        </Card>
      ) : (
        <div className="space-y-8">
          {groups.map(([projectId, projectConversations]) => {
            const project = projectById.get(projectId) ?? projectFallback(projectId);
            const projectName = project?.name || "Global";
            return (
              <section key={projectId} aria-labelledby={`active-project-${projectId}`}>
                <div className="mb-3 flex items-center gap-3 px-1">
                  {project ? (
                    <ProjectAvatar project={project} size="lg" className="bg-brand-icon/10" />
                  ) : (
                    <span className="flex h-10 w-10 items-center justify-center rounded-lg bg-brand-icon/10 text-brand-icon">
                      <FolderKanban className="h-5 w-5" />
                    </span>
                  )}
                  <div className="min-w-0 flex-1">
                    <h2 id={`active-project-${projectId}`} className="truncate text-base font-semibold text-foreground">
                      {projectName}
                    </h2>
                    <p className="text-xs text-muted-foreground">Active conversations</p>
                  </div>
                  <Badge variant="secondary">{projectConversations.length}</Badge>
                </div>
                <div className="space-y-3">
                  {projectConversations.map((conversation) => (
                    <ActiveConversationCard
                      key={conversation.sessionKey}
                      conversation={conversation}
                      agent={agentById.get(conversation.agentId)}
                      stopping={stoppingSessionKey === conversation.sessionKey}
                      onStop={() => void stopConversation(conversation)}
                    />
                  ))}
                </div>
              </section>
            );
          })}
        </div>
      )}
    </PageShell>
  );
}
