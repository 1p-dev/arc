import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { toast } from "sonner";
import {
  AlertTriangle,
  Bell,
  ExternalLink,
  FolderKanban,
  Infinity as InfinityIcon,
  MessageSquarePlus,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Terminal,
  Volume2,
  VolumeX,
  X,
  Send,
} from "lucide-react";
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import { ProgramIcon } from "@/components/permissions/PermissionModeBadge";
import {
  useJobsApi,
  useOperatorInbox,
  useOperatorRequests,
  type MailboxAlert,
  type OperatorRequest,
  type Run,
} from "@/gateway/jobsApi";
import { isUrgentNotificationLevel } from "@/lib/notification-level";
import { useGateway } from "@/gateway/hooks";
import {
  approvalProgramsOf,
  describeAlwaysAllow,
  expiredApprovalMessage,
  useExecApprovals,
  type ExecApprovalRequest,
  type ExecApprovalResolveResult,
} from "@/gateway/execApprovals";
import { describeAlwaysChoice, describeExecApprovalQuestion } from "@/lib/execApprovalQuestion";
import { CommandSeenGate } from "@/components/chat/useCommandSeen";
import { TAKE_ON_TEXT_CLASS, withMutedEscapes } from "@/components/chat/takeOnText";
import { useAgentsMonitor } from "@/monitors/hooks";
import { createChatKickoffSessionKey, navigateToChatKickoff } from "@/lib/chatKickoff";
import { cn } from "@/lib/utils";
import { HEADER_POPOVER_MARKER } from "@/lib/header-popover";
import { CORNER_POPUP_PLACEMENT, SEGMENT_ICON_STROKE, ShellTouchReach } from "@/components/shell/corner-segments";
import { groupNotificationsByProject } from "@/lib/notification-groups";
import { isNegativeMailboxAlert } from "@/lib/operator-alert-tone";
import {
  useProjectAwareNavigate,
  useSelectProjectForNavigation,
} from "@/hooks/useProjectAwareNavigate";
import { useProject } from "@/contexts/ProjectContext";
import { QuestionActions } from "@/components/operator/QuestionActions";
import { QuestionContext, QuestionTitle } from "@/components/operator/QuestionText";
import { WaitingOnOthersList } from "@/components/operator/WaitingOnOthersList";
import { InboxListFilters } from "@/components/notifications/InboxListFilters";
import {
  classifyClientInboxItem,
  emptyTextForInboxPreset,
  matchesInboxPresetFallback,
  type InboxListPresetId,
} from "@/lib/inbox-classification";
import { useSiteAssist } from "@/site-assist/SiteAssistContext";
import { assignInitialSessionProject } from "@/monitors/projects";
import { ShareRequestsInboxSection } from "@/components/sharing/ShareRequestsInboxSection";
import { withoutShareRequestBellRows } from "@/components/sharing/share-bell";
import { useRefreshShares, useShareJoinRequests } from "@/components/sharing/useChatShares";
import { chatPathForSessionKey } from "@/lib/chat-routes";
import { safeAppPath } from "@/lib/safe-app-path";
import { useIsMobile } from "@/hooks/use-mobile";
import { BellSheet, type BellStatus } from "@/mobile/BellSheet";
import { formatModeUntil, useActiveContactMode } from "@/gateway/notificationsApi";

/**
 * A notice (operator_notify): closed as soon as it is sent, because nothing
 * waits on it, so it reaches the bell only as an unread notice (#880). Read
 * only: no answer box, no expiry. Uses the single server classification rule.
 */
function isNotice(req: OperatorRequest): boolean {
  return classifyClientInboxItem(req) === "notice" && req.status !== "pending";
}

const NO_NOTICES: OperatorRequest[] = [];
const WEB_UI_ALERT_EVENT = "notification.web.alert";
const MAX_REPLY_ALERTS = 20;

type ReplyAlertItem = {
  chatId: string;
  agentId?: string;
  projectId?: string;
  ts: number;
};

function parseReplyAlertPayload(raw: unknown): ReplyAlertItem | null {
  if (!raw || typeof raw !== "object") return null;
  const payload = raw as {
    type?: unknown;
    kind?: unknown;
    chatId?: unknown;
    senderAgentId?: unknown;
    tags?: unknown;
    ts?: unknown;
  };
  if (payload.type !== "deliver" || payload.kind !== "reply") return null;
  const chatId = typeof payload.chatId === "string" ? payload.chatId.trim() : "";
  if (!chatId) return null;
  const explicitAgentId = typeof payload.senderAgentId === "string" ? payload.senderAgentId.trim() : "";
  const keyMatch = /^agent:([^:]+):/.exec(chatId);
  const agentId = explicitAgentId || keyMatch?.[1] || undefined;
  let projectId: string | undefined;
  if (Array.isArray(payload.tags)) {
    for (const tag of payload.tags) {
      if (typeof tag === "string" && tag.startsWith("project:")) {
        const value = tag.slice("project:".length).trim();
        if (value) {
          projectId = value;
          break;
        }
      }
    }
  }
  const ts = typeof payload.ts === "number" && Number.isFinite(payload.ts) ? payload.ts : Date.now();
  return { chatId, ...(agentId ? { agentId } : {}), ...(projectId ? { projectId } : {}), ts };
}

/** Open-chat nudge: a notification whose click opens a chat and starts a prompt. */
function isOpenChatNudge(req: OperatorRequest): boolean {
  return req.action?.kind === "open_chat";
}

/** Critical nudge whose click opens Help with a repair prompt. */
function isSiteAssistNudge(req: OperatorRequest): boolean {
  return req.action?.kind === "site_assist";
}

/** Authenticated in-app navigation, used for operator-only review pages. */
function isOpenPathNudge(req: OperatorRequest): boolean {
  return req.action?.kind === "open_path";
}

/** Critical-looking notice whose button restores the settings a boot swapped for a backup. */
function isRestoreSettingsNudge(req: OperatorRequest): boolean {
  return req.action?.kind === "restore_settings";
}

const SOUND_SETTING_KEY = "player-one:operator-inbox-sound";
const SESSION_KEY_REGEX = /\bagent:[^\s)\],;]+/;
const UUID_IN_PARENS_REGEX = /\(([0-9a-fA-F-]{36})\)/g;

let alertAudioContext: AudioContext | null = null;

/** An ISO time as ms, or null when absent or unreadable. */
function isoMs(iso: string | undefined): number | null {
  const ms = iso ? Date.parse(iso) : Number.NaN;
  return Number.isFinite(ms) ? ms : null;
}

function timeAgo(iso: string): string {
  const seconds = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

/**
 * Why a command approval would not save.
 *
 * "Expired or could not be saved" was one sentence for two different events,
 * and it told the operator nothing about either: on 2026-09-07 a click on
 * prompts that had timed out half an hour earlier produced exactly that, and
 * the chat, the agent and the operator each drew a different conclusion. When
 * the runtime says the id expired, say so and name the time.
 */
function resolveFailureText(result: ExecApprovalResolveResult): string {
  return result.expiredAtMs !== undefined
    ? expiredApprovalMessage(result.expiredAtMs)
    : "This command approval could not be saved.";
}

function readSoundPreference(): boolean {
  if (typeof window === "undefined") return true;
  try {
    const raw = window.localStorage.getItem(SOUND_SETTING_KEY);
    if (raw === null) return true;
    return raw !== "0";
  } catch {
    return true;
  }
}

function writeSoundPreference(enabled: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(SOUND_SETTING_KEY, enabled ? "1" : "0");
  } catch {
    // Ignore storage failures.
  }
}

function extractSessionKey(input?: string): string | null {
  if (!input) return null;
  const match = input.match(SESSION_KEY_REGEX);
  if (!match) return null;
  return match[0].replace(/[),.;]+$/, "");
}

function extractRunIds(input: string): string[] {
  const matches = Array.from(input.matchAll(UUID_IN_PARENS_REGEX));
  return matches.map((match) => match[1]);
}

type AudioWindow = Window & { webkitAudioContext?: typeof AudioContext };

/**
 * Two-voice notification cue. We pick the variant per-event so the
 * operator can tell from across the room whether a task failed or a
 * job completed without looking at the screen:
 *
 *   "positive"  rising perfect fourth (A5 -> D6, triangle), short and
 *               bright — used for plain Job complete / Job closed / info
 *               messages where no operator action is required.
 *   "negative"  falling minor third (B4 -> G4, square + a tiny bit of
 *               detune), darker timbre, slightly longer envelope —
 *               used for task_failure, plan rejected, pending
 *               operator_request, or anything that needs the operator
 *               to act.
 *
 * Both stay quiet (peak gain 0.06) so they don't dominate the room and
 * both share the same one-shot 2-note shape so the cadence still feels
 * like the same "Player One" sound family.
 */
type AlertTone = "positive" | "negative";

async function playAlertSound(tone: AlertTone = "negative"): Promise<void> {
  if (typeof window === "undefined") return;
  const AudioContextCtor = window.AudioContext ?? (window as AudioWindow).webkitAudioContext;
  if (!AudioContextCtor) return;

  if (!alertAudioContext) {
    alertAudioContext = new AudioContextCtor();
  }

  if (alertAudioContext.state === "suspended") {
    try {
      await alertAudioContext.resume();
    } catch {
      return;
    }
  }

  const makeTone = (
    startTime: number,
    fromHz: number,
    toHz: number,
    waveform: OscillatorType,
    durationSec: number,
  ) => {
    const oscillator = alertAudioContext!.createOscillator();
    const gain = alertAudioContext!.createGain();

    oscillator.type = waveform;
    oscillator.frequency.setValueAtTime(fromHz, startTime);
    oscillator.frequency.exponentialRampToValueAtTime(toHz, startTime + durationSec * 0.7);

    gain.gain.setValueAtTime(0.0001, startTime);
    gain.gain.exponentialRampToValueAtTime(0.06, startTime + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + durationSec);

    oscillator.connect(gain);
    gain.connect(alertAudioContext!.destination);
    oscillator.start(startTime);
    oscillator.stop(startTime + durationSec + 0.01);
  };

  const now = alertAudioContext.currentTime;
  if (tone === "positive") {
    // Rising perfect fourth, bright triangle — completion / good news.
    makeTone(now, 880, 1100, "triangle", 0.16);
    makeTone(now + 0.16, 1175, 1320, "triangle", 0.2);
  } else {
    // Falling minor third, square wave — failure / needs attention.
    makeTone(now, 494, 392, "square", 0.2);
    makeTone(now + 0.22, 392, 330, "square", 0.24);
  }
}

/** The approval's question, as the chat card asks it: "Can Nova use Python?". */
function approvalQuestion(request: ExecApprovalRequest, agentName: string | undefined): string {
  return describeExecApprovalQuestion({
    agentName,
    programs: approvalProgramsOf(request),
    recursiveForceDelete: request.recursiveForceDelete,
    deleteTargets: request.deleteTargets,
    openCommand: request.openCommand,
  });
}

const runPriority: Record<Run["status"], number> = {
  active: 5,
  pending: 4,
  planned: 3,
  done: 2,
  failed: 1,
  cancelled: 0,
};

/**
 * The bell: the floating status corner's h-8 round trigger (private-repo/1p/plans/ui-shell/
 * rulings 4 and 22, B21, B35), always on at every width. Opaque bg-card on the
 * raised tier with the inset square backing, neutral in every state; the red
 * and green tones are the badge's. The panel hangs at the corner's placement
 * with its nub and all four corners rounded (CORNER_POPUP_PLACEMENT, B45;
 * data-shell-corner), and a new arrival shakes and rings the bell three
 * times, then stops (B50).
 *
 * On a phone the bell is the whole status corner (private-repo/1p/plans/mobile-shell/, section 04): the panel is
 * the one sheet (mobile/BellSheet), the corner's readouts are its rows under the notifications (`status`, from
 * mobile/usePhoneBellStatus), and their alerts turn the bell's badge red as they turned their segments red.
 */
export default function OperatorInbox({ status }: { status?: BellStatus } = {}) {
  const phone = useIsMobile();
  const gateway = useGateway();
  const { active: activeNotificationMode } = useActiveContactMode(gateway);
  const activeModeUntil = formatModeUntil(activeNotificationMode?.endsAt);
  const location = useLocation();
  const navigate = useNavigate();
  const navigateInProject = useProjectAwareNavigate();
  const selectProjectForNavigation = useSelectProjectForNavigation();
  const { openWithPrompt } = useSiteAssist();
  const {
    enabled: projectsEnabled,
    ready: projectScopeReady,
    projects,
    scopeProjectId,
    lastProjectId,
  } = useProject();
  const currentProjectId = projectScopeReady
    ? (projectsEnabled ? scopeProjectId : lastProjectId)
    : undefined;
  const api = useJobsApi();
  const {
    messages,
    markRead: rawMarkRead,
    markAllRead: rawMarkAllRead,
  } = useOperatorInbox({
    includeRead: true,
    onlyInputNeeded: false,
    toOperatorOnly: true,
    onlyTaskFailureAlerts: false,
    limit: 20,
    offset: 0,
  });
  const [activePreset, setActivePreset] = useState<InboxListPresetId>("all");
  const {
    requests: allPendingRequests,
    notices: allUnreadNotices = NO_NOTICES,
    counts: serverCounts,
    serverFiltered = false,
    hasMore = false,
    loadingMore = false,
    loadMore,
    error: inboxError,
    retry: retryInbox,
    respond: respondToRequest,
    explain: explainRequest,
    cancel: cancelRequest,
    markNoticesRead,
    claimAction,
    finaliseAction,
    releaseAction,
  } = useOperatorRequests({
    view: "bell",
    preset: activePreset,
    status: "pending",
    limit: 50,
    includeUnreadNotices: true,
    includeCounts: true,
  });
  // Join requests (private-repo/1p/plans/shared-documents/ D6): their own section, first and at
  // once. A share's bell row stands for the requests that section already shows,
  // so it is left out of the generic list and never offers a generic answer.
  const { requests: shareJoinRequests } = useShareJoinRequests();
  const refreshShareRequests = useRefreshShares(null);
  const shareJoinShareIds = useMemo(() => new Set(shareJoinRequests.map((request) => request.shareId)), [shareJoinRequests]);
  const pendingRequests = useMemo(
    () => withoutShareRequestBellRows(allPendingRequests, shareJoinShareIds),
    [allPendingRequests, shareJoinShareIds],
  );
  const unreadNotices = useMemo(
    () => withoutShareRequestBellRows(allUnreadNotices, shareJoinShareIds),
    [allUnreadNotices, shareJoinShareIds],
  );
  // Notices marked read by opening the bell stay listed until it closes, so
  // opening it clears the badge without whisking away what it was opened for.
  const [heldNotices, setHeldNotices] = useState<OperatorRequest[]>(NO_NOTICES);
  const shownNotices = useMemo(() => {
    const byId = new Map<string, OperatorRequest>();
    for (const notice of heldNotices) {
      if (activePreset === "all" || matchesInboxPresetFallback(notice, activePreset)) {
        byId.set(notice.id, notice);
      }
    }
    for (const notice of unreadNotices) byId.set(notice.id, notice);
    return [...byId.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }, [activePreset, heldNotices, unreadNotices]);
  const readNotices = useCallback(
    (ids: string[]) => {
      if (ids.length === 0 || !markNoticesRead) return;
      void markNoticesRead(ids);
    },
    [markNoticesRead],
  );
  const dismissNotice = useCallback(
    (id: string) => {
      setHeldNotices((current) => current.filter((notice) => notice.id !== id));
      readNotices([id]);
    },
    [readNotices],
  );
  // A card waits in its chat first: the bell, the sound and this list take an
  // approval up only once it has gone unanswered for two minutes
  // (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md, section 8).
  const {
    overdue: execApprovals,
    expired: expiredExecApprovals = [],
    resolvingId: resolvingExecApprovalId,
    resolve: resolveExecApproval,
  } = useExecApprovals();
  // A take-on card (`openCommand`) is grouped apart from command approvals and headed as the card is (A-1127-14).
  const approvalGroups = useMemo(() => {
    const takeOn = (approval: { request: { openCommand?: boolean | null } }) => approval.request.openCommand === true;
    return [
      {
        key: "take-on",
        title: "Work to take on",
        Icon: ShieldCheck,
        pending: execApprovals.filter(takeOn),
        expired: expiredExecApprovals.filter(takeOn),
      },
      {
        key: "commands",
        title: "Command approvals",
        Icon: Terminal,
        pending: execApprovals.filter((approval) => !takeOn(approval)),
        expired: expiredExecApprovals.filter((approval) => !takeOn(approval)),
      },
    ];
  }, [execApprovals, expiredExecApprovals]);
  const { data: agentsState } = useAgentsMonitor();
  const agentNameOf = useCallback(
    (agentId: string | null | undefined): string | undefined => {
      if (!agentId) return undefined;
      const agent = agentsState?.agents.find((entry) => entry.id === agentId);
      return agent?.name || agentId;
    },
    [agentsState],
  );
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});
  const [sendingReplyId, setSendingReplyId] = useState<string | null>(null);
  // Tracked separately so reply and Site Assist requests ring the negative cue
  // while a new open-chat nudge rings the positive one.
  const prevReplyCountRef = useRef(0);
  const prevNudgeCountRef = useRef(0);
  const prevSiteAssistCountRef = useRef(0);
  const prevExecApprovalCountRef = useRef(0);

  const markRead = useCallback(
    (ids: string[]) => {
      for (const id of ids) dismissedIdsRef.current.add(id);
      return rawMarkRead(ids);
    },
    [rawMarkRead],
  );

  const markAllRead = useCallback(() => {
    for (const msg of messages) dismissedIdsRef.current.add(msg.id);
    return rawMarkAllRead();
  }, [messages, rawMarkAllRead]);
  const [open, setOpen] = useState(false);
  const [inboxView, setInboxView] = useState<"mine" | "others">("mine");
  const [otherRequests, setOtherRequests] = useState<OperatorRequest[]>(NO_NOTICES);
  const refreshOtherRequests = useCallback(() => {
    if (typeof api.listOperatorRequests !== "function") return;
    api
      .listOperatorRequests({ recipient: "others", limit: 30 })
      .then((rows) => {
        if (Array.isArray(rows)) setOtherRequests(rows);
      })
      .catch(() => {});
  }, [api]);
  useEffect(() => {
    refreshOtherRequests();
  }, [refreshOtherRequests]);
  useEffect(() => {
    if (open) {
      refreshOtherRequests();
    }
  }, [open, refreshOtherRequests]);
  useEffect(() => {
    if (!open) {
      setInboxView("mine");
    }
  }, [open]);
  const pendingOtherCount = useMemo(
    () => otherRequests.filter((req) => req.status === "pending").length,
    [otherRequests],
  );
  const [soundEnabled, setSoundEnabled] = useState<boolean>(() => readSoundPreference());
  const [hasFreshUnread, setHasFreshUnread] = useState(false);
  const [replyAlerts, setReplyAlerts] = useState<ReplyAlertItem[]>([]);
  // Counts the arrivals that flash the bell, so each one replays its three
  // beats (B50): the animated pieces are keyed on it.
  const [flashRun, setFlashRun] = useState(0);
  const flagFresh = useCallback(() => {
    setHasFreshUnread(true);
    setFlashRun((run) => run + 1);
  }, []);
  const openRef = useRef(open);
  openRef.current = open;
  const soundEnabledRef = useRef(soundEnabled);
  soundEnabledRef.current = soundEnabled;

  // Routed reply alerts (`notification.web.alert`, kind: "reply", N-10):
  // ephemeral chat pointers (never stored in the inbox) that light the bell
  // when the active mode routes Normal alerts to the web UI.
  useEffect(() => {
    if (typeof gateway?.on !== "function") return;
    return gateway.on(WEB_UI_ALERT_EVENT, (raw: unknown) => {
      const alert = parseReplyAlertPayload(raw);
      if (!alert) return;
      setReplyAlerts((current) => [
        alert,
        ...current.filter((entry) => entry.chatId !== alert.chatId),
      ].slice(0, MAX_REPLY_ALERTS));
      if (!openRef.current) flagFresh();
      if (soundEnabledRef.current) void playAlertSound("positive");
    });
  }, [gateway, flagFresh]);

  // Opening a chat directly clears any pending reply alert pointing to it.
  useEffect(() => {
    const pathname = location.pathname;
    if (!pathname) return;
    setReplyAlerts((current) => {
      const next = current.filter((alert) => chatPathForSessionKey(alert.chatId) !== pathname);
      return next.length === current.length ? current : next;
    });
  }, [location.pathname]);
  const [acknowledgedNotificationKeys, setAcknowledgedNotificationKeys] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [startingMessageId, setStartingMessageId] = useState<string | null>(null);
  const [openingMessageId, setOpeningMessageId] = useState<string | null>(null);
  const [openingRequestId, setOpeningRequestId] = useState<string | null>(null);
  const initializedRef = useRef(false);
  const knownMessageIdsRef = useRef<Set<string>>(new Set());
  const dismissedIdsRef = useRef<Set<string>>(new Set());
  const sessionKeyCacheRef = useRef<Map<string, string>>(new Map());

  const parseUnblockedRunIds = (body: string): string[] => {
    const marker = "Unblocked runs:";
    const idx = body.indexOf(marker);
    if (idx < 0) return [];
    return extractRunIds(body.slice(idx + marker.length));
  };

  useEffect(() => {
    writeSoundPreference(soundEnabled);
  }, [soundEnabled]);

  const activeMessages = messages.filter(
    (msg) => msg.readBy.length === 0 && !dismissedIdsRef.current.has(msg.id),
  );
  // Pending requests split by intent: reply requests and Site Assist repairs
  // are negative/red; open-chat nudges are positive/green.
  const replyRequests = pendingRequests.filter((r) => !isOpenChatNudge(r) && !isSiteAssistNudge(r));
  const nudgeRequests = pendingRequests.filter(isOpenChatNudge);
  const siteAssistRequests = pendingRequests.filter(isSiteAssistNudge);
  const effectiveUnread =
    activeMessages.length +
    pendingRequests.length +
    unreadNotices.length +
    execApprovals.length +
    shareJoinRequests.length +
    replyAlerts.length;
  const bellRequests = useMemo(() => [...pendingRequests, ...shownNotices], [pendingRequests, shownNotices]);
  const visibleBellRequests = useMemo(
    () =>
      activePreset === "all" || serverFiltered
        ? bellRequests
        : bellRequests.filter((req) => matchesInboxPresetFallback(req, activePreset)),
    [activePreset, serverFiltered, bellRequests],
  );
  const notificationGroups = useMemo(
    () =>
      groupNotificationsByProject(
        visibleBellRequests,
        activePreset === "all" ? messages : [],
        projects,
      ),
    [activePreset, messages, visibleBellRequests, projects],
  );

  // Classify each unread message as "needs attention" (negative) vs
  // "positive notification" (success/info). The bell shell colour is
  // driven by the negative count only -- a green "Job complete" alert
  // shouldn't drag the bell red just because it's also unread. Total
  // unread count on the badge stays the same so the operator sees a
  // truthful number, only the colour changes meaning.
  //
  // Explicit Job complete / Job closed subjects are positive, including older
  // clean-completion rows that incorrectly carried inputNeeded=true.
  // Negative otherwise if: explicit task_failure alertKind, input is needed,
  //   or the subject starts with a clearly-negative keyword
  //   (failure / alert / error).
  // Positive otherwise (Job complete, Job closed, generic info).
  // Runtime-side subjects that indicate the operator needs to act
  // (orchestrator.ts, task-fail.ts, task-retry.ts, task-submit-plan.ts,
  // task-reject-plan.ts). Keep this in sync with those tools when new
  // negative subjects are added.
  const negativeUnreadMessages = activeMessages.filter(isNegativeMailboxAlert);
  // Positive = good-news messages + open-chat nudges (informational, click to
  // learn). Negative = failure/needs-action messages + pending reply-requests.
  // A notice is news, not a demand: it counts as good news unless it was
  // sent as critical.
  const criticalNoticeCount = unreadNotices.filter((notice) => isUrgentNotificationLevel(notice.urgency)).length;
  // Switching to a narrow tag filter (e.g. "From flows") must not zero out the
  // bell badge when unfiltered items are still waiting on the server.
  const useUnfilteredCounts = activePreset !== "all" && serverFiltered && serverCounts != null;
  const badgeNegativeRequests = useUnfilteredCounts
    ? serverCounts.presets.questions
    : replyRequests.length + siteAssistRequests.length + criticalNoticeCount;
  const badgePositiveRequests = useUnfilteredCounts
    ? Math.max(0, serverCounts.total - serverCounts.presets.questions)
    : nudgeRequests.length + (unreadNotices.length - criticalNoticeCount);
  const positiveUnreadCount =
    activeMessages.length -
    negativeUnreadMessages.length +
    badgePositiveRequests +
    replyAlerts.length;
  const negativeUnread =
    negativeUnreadMessages.length +
    badgeNegativeRequests +
    execApprovals.length +
    shareJoinRequests.length;
  const notificationKeys = [
    ...activeMessages.map((message) => `message:${message.id}`),
    ...pendingRequests.map((request) => `request:${request.id}`),
    ...unreadNotices.map((notice) => `notice:${notice.id}`),
    ...execApprovals.map((approval) => `approval:${approval.id}`),
    ...shareJoinRequests.map((request) => `share-request:${request.requestId}`),
    ...replyAlerts.map((alert) => `reply:${alert.chatId}:${alert.ts}`),
  ];
  const hasUnseenNotifications = notificationKeys.some(
    (key) => !acknowledgedNotificationKeys.has(key),
  );

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (!nextOpen) return;

    // Opening the bell reads its notices: the badge stops counting them now,
    // and they stay in the list until the bell closes.
    if (allUnreadNotices.length > 0) {
      setHeldNotices(unreadNotices.map((notice) => ({ ...notice, unread: false })));
      // The share bell rows too: the Join requests section is where they were read.
      readNotices(allUnreadNotices.map((notice) => notice.id));
    }

    setAcknowledgedNotificationKeys((current) => {
      if (
        current.size === notificationKeys.length &&
        notificationKeys.every((key) => current.has(key))
      ) {
        return current;
      }
      return new Set(notificationKeys);
    });
  };

  useEffect(() => {
    const nextKnown = new Set(activeMessages.map((msg) => msg.id));

    if (!initializedRef.current) {
      initializedRef.current = true;
      knownMessageIdsRef.current = nextKnown;
      return;
    }

    const prevKnown = knownMessageIdsRef.current;
    const newMessages = activeMessages.filter((msg) => !prevKnown.has(msg.id));
    knownMessageIdsRef.current = nextKnown;

    // No new message: nothing to flash for. Clearing the flash is the
    // effectiveUnread effect's job alone; this effect runs on every render
    // (activeMessages is a fresh array each time), so clearing it here when
    // the mailbox was empty cancelled every notice's, request's and
    // approval's flash one render after it started.
    if (newMessages.length === 0) return;

    if (!open) flagFresh();
    if (soundEnabled) {
      // If ANY of the new messages is negative (failure / needs review)
      // play the negative cue so it isn't masked by a good-news ping in
      // the same batch. Mixed batches happen when many events arrive
      // between two poll ticks.
      const tone: AlertTone = newMessages.some(isNegativeMailboxAlert) ? "negative" : "positive";
      void playAlertSound(tone);
    }
  }, [activeMessages, flagFresh, open, soundEnabled]);

  // Fire the bell animation + sound when a new operator_request arrives.
  // Reply and Site Assist requests need action, so they use the negative cue.
  // An open-chat nudge stays informational and uses the positive cue.
  useEffect(() => {
    const prevReply = prevReplyCountRef.current;
    const prevNudge = prevNudgeCountRef.current;
    const prevSiteAssist = prevSiteAssistCountRef.current;
    prevReplyCountRef.current = replyRequests.length;
    prevNudgeCountRef.current = nudgeRequests.length;
    prevSiteAssistCountRef.current = siteAssistRequests.length;
    const grewReply = replyRequests.length > prevReply;
    const grewNudge = nudgeRequests.length > prevNudge;
    const grewSiteAssist = siteAssistRequests.length > prevSiteAssist;
    if (grewReply || grewNudge || grewSiteAssist) {
      if (!open) flagFresh();
      if (soundEnabled) {
        void playAlertSound(grewReply || grewSiteAssist ? "negative" : "positive");
      }
    }
  }, [replyRequests.length, nudgeRequests.length, siteAssistRequests.length, flagFresh, open, soundEnabled]);

  // A new notice flashes the bell and rings like a nudge; a critical one
  // rings the negative cue.
  const prevNoticeIdsRef = useRef<Set<string> | null>(null);
  useEffect(() => {
    const previous = prevNoticeIdsRef.current;
    prevNoticeIdsRef.current = new Set(unreadNotices.map((notice) => notice.id));
    if (previous === null) return;
    const fresh = unreadNotices.filter((notice) => !previous.has(notice.id));
    if (fresh.length === 0) return;
    if (!open) flagFresh();
    if (soundEnabled) {
      void playAlertSound(fresh.some((notice) => isUrgentNotificationLevel(notice.urgency)) ? "negative" : "positive");
    }
  }, [unreadNotices, flagFresh, open, soundEnabled]);

  // Read notices leave the bell once it closes, however it was closed.
  useEffect(() => {
    if (!open) setHeldNotices(NO_NOTICES);
  }, [open]);

  useEffect(() => {
    const previous = prevExecApprovalCountRef.current;
    prevExecApprovalCountRef.current = execApprovals.length;
    if (execApprovals.length <= previous) return;
    if (!open) flagFresh();
    if (soundEnabled) void playAlertSound("negative");
  }, [execApprovals.length, flagFresh, open, soundEnabled]);

  const submitReply = useCallback(
    async (request: OperatorRequest) => {
      const draft = (replyDrafts[request.id] ?? "").trim();
      if (!draft) return;
      setSendingReplyId(request.id);
      try {
        const ok = await respondToRequest(request.id, draft);
        if (ok) {
          setReplyDrafts((prev) => {
            const next = { ...prev };
            delete next[request.id];
            return next;
          });
        }
      } finally {
        setSendingReplyId(null);
      }
    },
    [replyDrafts, respondToRequest],
  );

  useEffect(() => {
    if (open) setHasFreshUnread(false);
  }, [open]);

  useEffect(() => {
    if (effectiveUnread === 0) setHasFreshUnread(false);
  }, [effectiveUnread]);

  const startNextRun = async (jobId: string, messageId: string, body: string) => {
    const runId = parseUnblockedRunIds(body)[0];
    if (!runId) return;

    setStartingMessageId(messageId);
    try {
      const res = await api.startRun(jobId, runId);
      if (!res.ok) return;
      const payload = res.payload as { sessionKey: string };
      sessionKeyCacheRef.current.set(jobId, payload.sessionKey);
      await markRead([messageId]).catch(() => {});
      setOpen(false);
      navigateInProject(`/chat/${payload.sessionKey.replaceAll(":", "/")}`);
    } finally {
      setStartingMessageId(null);
    }
  };

  const resolveSessionKey = useCallback(
    async (msg: MailboxAlert): Promise<string | null> => {
      const inlineSessionKey = msg.sessionKeyHint ?? extractSessionKey(msg.subject);
      if (inlineSessionKey) return inlineSessionKey;

      const cached = sessionKeyCacheRef.current.get(msg.jobId);
      if (cached) return cached;

      const detail = await api.getJob(msg.jobId);
      if (!detail) return null;

      const referencedRunIds = msg.runIdHints ?? [];
      const sessionFromReferencedRun = referencedRunIds
        .map((runId) => detail.runs.find((run) => run.id === runId)?.coordinatorSessionKey)
        .find((key): key is string => Boolean(key));

      const bestRun = [...detail.runs]
        .sort((a, b) => runPriority[b.status] - runPriority[a.status] || b.order - a.order)
        .find((run) => Boolean(run.coordinatorSessionKey));

      const sessionFromRuns = bestRun?.coordinatorSessionKey;

      const resolved =
        detail.job.createdBySession ??
        sessionFromReferencedRun ??
        sessionFromRuns ??
        detail.job.team.coordinator.sessionKey ??
        null;

      if (resolved) {
        sessionKeyCacheRef.current.set(msg.jobId, resolved);
      }

      return resolved;
    },
    [api],
  );

  const resolveRequestSessionKey = useCallback(
    async (req: OperatorRequest): Promise<string | null> => {
      if (req.source.kind === "agent") {
        const sessionKey = req.source.sessionKey;
        return typeof sessionKey === "string" && sessionKey.trim() ? sessionKey.trim() : null;
      }

      if (req.source.kind !== "job") return null;
      const jobId = typeof req.source.jobId === "string" ? req.source.jobId : "";
      if (!jobId) return null;

      const cached = sessionKeyCacheRef.current.get(jobId);
      if (cached) return cached;

      const detail = await api.getJob(jobId);
      if (!detail) return null;

      const runId = typeof req.source.runId === "string" ? req.source.runId : "";
      const sourceRunSession = runId
        ? detail.runs.find((run) => run.id === runId)?.coordinatorSessionKey
        : undefined;

      const bestRun = [...detail.runs]
        .sort((a, b) => runPriority[b.status] - runPriority[a.status] || b.order - a.order)
        .find((run) => Boolean(run.coordinatorSessionKey));

      const resolved =
        detail.job.createdBySession ??
        sourceRunSession ??
        bestRun?.coordinatorSessionKey ??
        detail.job.team.coordinator.sessionKey ??
        null;

      if (resolved) sessionKeyCacheRef.current.set(jobId, resolved);
      return resolved;
    },
    [api],
  );

  const openOperatorRequestContext = useCallback(
    async (req: OperatorRequest) => {
      if (openingRequestId) return;
      setOpeningRequestId(req.id);

      try {
        const sessionKey = await resolveRequestSessionKey(req);
        setOpen(false);
        if (sessionKey) {
          navigateInProject(`/chat/${sessionKey.replaceAll(":", "/")}`, req.projectId);
          return;
        }

        if (req.source.kind === "job" && typeof req.source.jobId === "string") {
          navigateInProject(`/jobs/${encodeURIComponent(req.source.jobId)}/team`, req.projectId);
        } else {
          navigate("/activity");
        }
      } finally {
        setOpeningRequestId(null);
      }
    },
    [navigate, navigateInProject, openingRequestId, resolveRequestSessionKey],
  );

  // Open-chat nudge click: open a fresh chat with the action's agent (default
  // main) and auto-send its prompt, then clear the nudge from the bell.
  const openChatNudge = useCallback(
    async (req: OperatorRequest) => {
      const action = req.action;
      if (action?.kind !== "open_chat" || openingRequestId) return;
      setOpeningRequestId(req.id);
      let claimToken: string | undefined;
      let finalised = false;
      try {
        const claim = await claimAction(req.id);
        claimToken = claim.claimToken; // secret-scan-ok -- short-lived action lease
        const projectId = action.projectId ?? req.projectId;
        const sessionKey = createChatKickoffSessionKey(action.agentId);
        if (projectId) {
          await assignInitialSessionProject(gateway, sessionKey, projectId);
        }
        // Consume the notification only after the target session is ready, but
        // before navigation lets this browser proceed. The leased token makes
        // this the single winning client across every open Player One window.
        await finaliseAction(req.id, claimToken);
        finalised = true;
        setOpen(false);
        selectProjectForNavigation(projectId);
        navigateToChatKickoff(navigate, action.prompt, action.agentId, {
          sessionKey,
          hidden: action.hidden,
        });
      } catch (error) {
        if (claimToken && !finalised) {
          await releaseAction(req.id, claimToken).catch(() => {});
        }
        toast.error(error instanceof Error ? error.message : "Could not start the Project review.");
      } finally {
        setOpeningRequestId(null);
      }
    },
    [
      claimAction,
      finaliseAction,
      gateway,
      navigate,
      openingRequestId,
      releaseAction,
      selectProjectForNavigation,
    ],
  );

  // Site Assist actions use the same server lease, so two open Player One windows
  // cannot both send the same repair prompt.
  const openSiteAssistNudge = useCallback(
    async (req: OperatorRequest) => {
      const action = req.action;
      if (action?.kind !== "site_assist" || openingRequestId) return;
      setOpeningRequestId(req.id);
      let claimToken: string | undefined;
      let finalised = false;
      try {
        const claim = await claimAction(req.id);
        claimToken = claim.claimToken; // secret-scan-ok -- short-lived action lease
        await finaliseAction(req.id, claimToken);
        finalised = true;
        setOpen(false);
        openWithPrompt(action.prompt, { forceSend: true });
      } catch (error) {
        if (claimToken && !finalised) {
          await releaseAction(req.id, claimToken).catch(() => {});
        }
        toast.error(error instanceof Error ? error.message : "Could not open Help.");
      } finally {
        setOpeningRequestId(null);
      }
    },
    [claimAction, finaliseAction, openWithPrompt, openingRequestId, releaseAction],
  );

  const openPathNudge = useCallback(
    async (req: OperatorRequest) => {
      const action = req.action;
      // The path is agent-written: only one of this app's own paths, as the browser resolves it, is opened.
      const target = action?.kind === "open_path" ? safeAppPath(action.path) : null;
      if (!target || openingRequestId) {
        return;
      }
      setOpeningRequestId(req.id);
      let claimToken: string | undefined;
      let finalised = false;
      try {
        const claim = await claimAction(req.id);
        claimToken = claim.claimToken; // secret-scan-ok -- short-lived action lease
        await finaliseAction(req.id, claimToken);
        finalised = true;
        setOpen(false);
        navigate(target);
      } catch (error) {
        if (claimToken && !finalised) {
          await releaseAction(req.id, claimToken).catch(() => {});
        }
        toast.error(error instanceof Error ? error.message : "Could not open this page.");
      } finally {
        setOpeningRequestId(null);
      }
    },
    [claimAction, finaliseAction, navigate, openingRequestId, releaseAction],
  );

  const restoreSettingsNudge = useCallback(
    async (req: OperatorRequest) => {
      if (req.action?.kind !== "restore_settings" || openingRequestId) return;
      setOpeningRequestId(req.id);
      try {
        // The runtime claims and finishes the action itself; only it knows
        // whether the restore was written.
        const result = await api.restoreSwappedSettings(req.id);
        if (result.ok) {
          toast.success(result.message);
        } else {
          toast.error(result.message);
        }
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "Could not restore your settings.");
      } finally {
        setOpeningRequestId(null);
      }
    },
    [api, openingRequestId],
  );

  const openAlertChat = useCallback(
    async (msg: MailboxAlert) => {
      if (openingMessageId || startingMessageId) return;
      setOpeningMessageId(msg.id);

      try {
        await markRead([msg.id]).catch(() => {});
        const sessionKey = await resolveSessionKey(msg);
        setOpen(false);
        if (sessionKey) {
          navigateInProject(`/chat/${sessionKey.replaceAll(":", "/")}`, msg.projectId);
        } else {
          navigateInProject(`/jobs/${encodeURIComponent(msg.jobId)}/team`, msg.projectId);
        }
      } finally {
        setOpeningMessageId(null);
      }
    },
    [markRead, navigateInProject, openingMessageId, resolveSessionKey, startingMessageId],
  );

  // On a phone the corner's readouts are rows of the bell's sheet (mobile shell section 04), so their alerts are the
  // bell's: counted on its red badge, red while they last as the segments are, and a new one shakes it.
  const alarms = phone ? (status?.alarms ?? 0) : 0;
  const shouldFlash = (hasFreshUnread && effectiveUnread > 0) || (alarms > 0 && Boolean(status?.animate));
  const flashKey = `${flashRun}-${alarms > 0 ? (status?.attentionKey ?? "") : ""}`;
  // Bell state derived purely from the unread mailbox + pending request
  // queue. Single source of truth: the runtime already emits a mailbox
  // message for every job/task lifecycle event (Job complete / Task
  // failed / Orchestrator alert / etc.), so we just classify those.
  //   red:   any negative unread OR pending operator_request
  //   green: only positive unread (no negatives, no pendings)
  //   neutral: nothing unread, nothing pending
  // The colour is the badge's alone: the bell itself stays the floating row's
  // neutral circle, as the mock draws it (private-repo/1p/plans/ui-shell/ B32).
  // Earlier iterations also summed job.counts.tasksFailed/tasksDone, but
  // those are cumulative and a stale failure from days ago would keep
  // the bell red forever. The mailbox is delta-correct: Mark all read
  // clears it, new events bring it back.
  const needsLook = negativeUnread + alarms;
  const showFailed = needsLook > 0;
  const showDone = !showFailed && positiveUnreadCount > 0;
  const highlightFailed = (hasUnseenNotifications && negativeUnread > 0) || alarms > 0;
  const highlightDone = hasUnseenNotifications && showDone;
  const trigger = (
    <button
      data-shell-bell=""
      className={cn(
        "group relative flex items-center justify-center transition-all",
        // The floating row's surface (.shell-float, B34) as a 32px circle.
        "shell-float w-8",
        // Neutral in every state. Open, it takes the pressed tone the mock
        // gives its round buttons.
        "text-foreground hover:bg-accent data-[state=open]:bg-accent",
      )}
      aria-label={
        showFailed
          ? `Needs attention (${needsLook} alerts)`
          : showDone
            ? `Tasks complete (${positiveUnreadCount})`
            : "Operator alerts"
      }
      title={
        showFailed
          ? "Needs attention — click to review"
          : showDone
            ? "Tasks complete — click to dismiss"
            : "Operator alerts"
      }
    >
      {/* The row's glyph: 16px at the 1.75 stroke (the mock's svg.i). A new
          arrival shakes it and rings the circle three times, then both
          stop (B50); the shake moves a wrapper span, since Chrome cannot
          run a transform animation on an svg on the compositor. */}
      <span key={flashKey} className={cn("inline-flex", shouldFlash && "alert-bell-icon-flash")}>
        <Bell className="h-4 w-4" strokeWidth={SEGMENT_ICON_STROKE} aria-hidden="true" />
      </span>
      {shouldFlash ? (
        <span key={`ripple-${flashKey}`} aria-hidden="true" data-alert-ripple className="alert-bell-ripple" />
      ) : null}
      {/*
       * The badge carries the state on a neutral bell:
       *   red   -> count of negative unread (incl. pending requests)
       *   green -> count of positive unread
       *   quiet -> either count once it has been seen (the mock's
       *            .badge.quiet, the muted tone)
       * No badge when nothing's unread.
       * The badge is the mock's (private-repo/1p/plans/ui-shell/ B16, B32): a 16px pill
       * on an opaque fill with 10px semibold digits at -3px top and right
       * of the circle, no ring, round rather than squircle.
      */}
      {showFailed || showDone ? (
        <span
          className={cn(
            "absolute -right-[3px] -top-[3px] z-10 flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-semibold leading-4 [corner-shape:round]",
            highlightFailed
              ? "bg-destructive text-destructive-foreground"
              : highlightDone
                ? "bg-success text-success-foreground"
                : "bg-muted-foreground text-background",
          )}
        >
          {showFailed
            ? needsLook > 9 ? "9+" : needsLook
            : positiveUnreadCount > 9 ? "9+" : positiveUnreadCount}
        </span>
      ) : null}
      {/* A finger gets about 44px (dev-skills/ui-responsive). */}
      <ShellTouchReach />
    </button>
  );
  const head = (
    <>
      <div className="flex items-center justify-between gap-2 px-4 py-3 border-b border-border">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-sm font-semibold text-foreground shrink-0">Operator Alerts</span>
          {activeNotificationMode ? (
            <button
              type="button"
              data-testid="inbox-active-mode-pill"
              onClick={() => {
                setOpen(false);
                navigate("/admin/alerts");
              }}
              title="Open alert modes in Admin > Alerts"
              className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/60 px-2 py-0.5 text-[11px] font-medium text-muted-foreground hover:bg-accent hover:text-foreground transition-colors max-w-[11rem] truncate"
            >
              <span className="h-1.5 w-1.5 rounded-full bg-[hsl(var(--status-done))] shrink-0" aria-hidden="true" />
              <span className="truncate">
                {activeNotificationMode.modeName}
                {activeModeUntil ? ` · ${activeModeUntil.short}` : ""}
              </span>
            </button>
          ) : null}
        </div>
        {inboxView === "mine" && activeMessages.length + pendingRequests.length + replyAlerts.length > 0 && (
          <button
            onClick={() => {
              // "Mark all read" should map to the operator's mental model:
              // clear EVERYTHING that's keeping the bell red. Mailbox
              // markAllRead handles the messages; we also fire-and-forget
              // cancel each pending operator_request so a stale unanswered
              // ask doesn't leave the bell red indefinitely.
              void markAllRead();
              setReplyAlerts([]);
              for (const req of pendingRequests) {
                void cancelRequest(req.id).catch(() => {});
              }
            }}
            className="text-xs text-muted-foreground hover:text-foreground transition-colors"
          >
            Mark all read
          </button>
        )}
      </div>
      <div className="flex items-center justify-between px-4 py-2.5 border-b border-border bg-muted/20">
        <div className="flex items-center gap-2">
          {soundEnabled ? (
            <Volume2 className="w-3.5 h-3.5 text-muted-foreground" />
          ) : (
            <VolumeX className="w-3.5 h-3.5 text-muted-foreground" />
          )}
          <span className="text-xs text-foreground">Sound alerts</span>
        </div>
        <Switch
          checked={soundEnabled}
          onCheckedChange={(checked) => setSoundEnabled(Boolean(checked))}
          aria-label="Toggle alert sound"
        />
      </div>
      {otherRequests.length > 0 ? (
        <div
          data-testid="operator-inbox-view-tabs"
          role="tablist"
          aria-label="Inbox views"
          className="flex items-center gap-1 border-b border-border bg-muted/10 px-3 py-1.5"
        >
          <button
            type="button"
            role="tab"
            aria-selected={inboxView === "mine"}
            onClick={() => setInboxView("mine")}
            className={cn(
              "rounded-full px-2.5 py-1 text-[11px] font-semibold transition-colors",
              inboxView === "mine"
                ? "bg-primary text-primary-foreground"
                : "text-muted-foreground hover:bg-accent hover:text-foreground",
            )}
          >
            Inbox
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={inboxView === "others"}
            onClick={() => setInboxView("others")}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-semibold transition-colors",
              inboxView === "others"
                ? "bg-primary text-primary-foreground"
                : "text-muted-foreground hover:bg-accent hover:text-foreground",
            )}
          >
            Waiting on others
            {pendingOtherCount > 0 ? (
              <span className="rounded-full bg-background/20 px-1.5 text-[10px] tabular-nums">
                {pendingOtherCount}
              </span>
            ) : null}
          </button>
        </div>
      ) : null}
      {inboxView === "mine" ? (
        <InboxListFilters
          value={activePreset}
          onChange={(next) => setActivePreset(next as InboxListPresetId)}
          counts={serverCounts}
          density="compact"
          testId="bell-inbox-filters"
        />
      ) : null}
    </>
  );
  const showAuxiliarySections = activePreset === "all";
  const hasVisibleItems =
    notificationGroups.length > 0 ||
    (showAuxiliarySections &&
      (execApprovals.length > 0 ||
        expiredExecApprovals.length > 0 ||
        shareJoinRequests.length > 0 ||
        replyAlerts.length > 0));
  const list = (
    <>
      {inboxError ? (
        <div
          role="alert"
          data-testid="bell-inbox-error"
          className="flex items-center justify-between gap-2 border-b border-destructive/30 bg-destructive/10 px-4 py-2 text-xs text-destructive"
        >
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">{inboxError}</span>
          </span>
          {retryInbox ? (
            <button
              type="button"
              onClick={retryInbox}
              className="inline-flex shrink-0 items-center gap-1 rounded-full border border-destructive/40 bg-card px-2 py-0.5 text-[11px] font-semibold text-foreground hover:bg-accent cursor-pointer"
            >
              <RefreshCw className="h-3 w-3" />
              Retry
            </button>
          ) : null}
        </div>
      ) : null}
      {showAuxiliarySections ? (
        <>
          <ShareRequestsInboxSection
            requests={shareJoinRequests}
            onAnswered={refreshShareRequests}
            onOpenChat={(sessionKey) => {
              setOpen(false);
              navigate(chatPathForSessionKey(sessionKey));
            }}
          />
          {/* Take-on cards (A-1127-14) ask about work, not a command: their own group, headed as the card is. */}
          {approvalGroups.map((group) =>
        group.pending.length > 0 || group.expired.length > 0 ? (
        <section key={group.key} className="border-b border-border" data-exec-approval-group={group.key}>
          <div className="sticky top-0 z-10 flex items-center gap-2 border-b border-border bg-muted/90 px-4 py-1.5 backdrop-blur-sm">
            <group.Icon aria-hidden className="h-3.5 w-3.5 text-destructive" />
            <span className="flex-1 text-xs font-semibold text-foreground">
              {group.title}
            </span>
            <span className="text-[10px] tabular-nums text-muted-foreground">
              {group.pending.length}
            </span>
          </div>
          {group.pending.map((approval) => {
            const command =
              approval.request.commandPreview?.trim() || approval.request.command.trim();
            const resolving = resolvingExecApprovalId === approval.id;
            const sessionKey = approval.request.sessionKey?.trim();
            const alwaysAllow = describeAlwaysAllow(approval.request);
            const programs = approvalProgramsOf(approval.request);
            const alwaysChoice = describeAlwaysChoice({
              recursiveForceDelete: approval.request.recursiveForceDelete,
              programs,
              agentName: agentNameOf(approval.request.agentId),
            });
            const answer = (decision: "allow-once" | "allow-always" | "deny") => {
              void resolveExecApproval(approval.id, decision).then((result) => {
                if (!result.ok) toast.error(resolveFailureText(result));
              });
            };
            return (
              <div
                key={approval.id}
                className="border-b border-border/50 bg-destructive/5 px-4 py-3"
              >
                <div className="flex items-start gap-2">
                  {/* A take-on card asks about work, not a program: a shield, as on the chat card. */}
                  {approval.request.openCommand ? (
                    <ShieldCheck
                      aria-hidden
                      data-exec-approval-take-on-icon
                      className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground"
                    />
                  ) : (
                    <ProgramIcon program={programs[0] ?? ""} className="mt-0.5 h-3.5 w-3.5 text-muted-foreground" />
                  )}
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-semibold text-foreground">
                      {approvalQuestion(approval.request, agentNameOf(approval.request.agentId))}
                    </p>
                    {/* Capped and scrollable, never clipped: on a 390px
                        phone a wrapped command needs several times the
                        height it once had, and the buttons stay on screen. */}
                    {/* A take-on card's Once waits until its text has been seen, as on the chat's card. */}
                    <CommandSeenGate gated={approval.request.openCommand === true}>
                      {(seen) => (
                        <>
                    <p
                      ref={seen.boxRef}
                      onScroll={seen.onScroll}
                      data-exec-approval-command={approval.id}
                      className={cn(
                        "mt-1 max-h-24 touch-pan-x touch-pan-y touch-pinch-zoom overflow-auto overscroll-contain whitespace-pre-wrap break-words rounded bg-muted/60 px-2 py-1",
                        // A take-on card's text is drawn as the chat's card draws it (`takeOnText.tsx`).
                        approval.request.openCommand ? TAKE_ON_TEXT_CLASS : "font-mono text-[11px] text-foreground/80",
                      )}
                    >
                      {approval.request.openCommand ? withMutedEscapes(command) : command}
                    </p>
                    <p className="mt-1 text-[11px] text-muted-foreground">
                      {timeAgo(new Date(approval.createdAtMs).toISOString())}
                    </p>
                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        disabled={resolving || !seen.seen}
                        title={seen.seen ? "Run it this time only" : "Read the whole text first"}
                        onClick={() => answer("allow-once")}
                        className="inline-flex items-center gap-1 rounded-xl bg-primary px-2.5 py-1 text-[11px] font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
                      >
                        <Play className="h-3 w-3" />
                        Once
                      </button>
                      {alwaysAllow.offered ? (
                        <button
                          type="button"
                          disabled={resolving}
                          title={alwaysChoice.title}
                          onClick={() => answer("allow-always")}
                          className="inline-flex items-center gap-1 rounded-xl border border-border bg-card px-2.5 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
                        >
                          <InfinityIcon className="h-3 w-3" />
                          {alwaysChoice.label}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        disabled={resolving}
                        title="Not this time"
                        onClick={() => answer("deny")}
                        className="inline-flex items-center gap-1 rounded-xl border border-border bg-card px-2.5 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
                      >
                        <X className="h-3 w-3" />
                        No
                      </button>
                      {sessionKey ? (
                        <button
                          type="button"
                          onClick={() => {
                            setOpen(false);
                            navigateInProject(`/chat/${sessionKey.replaceAll(":", "/")}`);
                          }}
                          className="inline-flex items-center gap-1 rounded-xl px-2 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                        >
                          <ExternalLink className="h-3 w-3" />
                          Open chat
                        </button>
                      ) : null}
                    </div>
                        </>
                      )}
                    </CommandSeenGate>
                    {alwaysAllow.offered && alwaysChoice.note ? (
                      <p className="mt-1 text-[11px] text-muted-foreground" data-exec-approval-always-note>
                        {alwaysChoice.note}
                      </p>
                    ) : null}
                  </div>
                </div>
              </div>
            );
          })}
          {/* Expired prompts stay on the list for an hour, marked and
              without actions. They carry no badge -- nothing needs doing --
              but they are the only answer to "the agent said it asked me
              and I never saw a prompt". */}
          {group.expired.map((approval) => {
            const command =
              approval.request.commandPreview?.trim() || approval.request.command.trim();
            const sessionKey = approval.request.sessionKey?.trim();
            return (
              <div
                key={approval.id}
                className="border-b border-border/50 px-4 py-3 opacity-70"
                data-exec-approval-expired={approval.id}
              >
                <div className="flex items-start gap-2">
                  <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-muted-foreground" />
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-semibold text-muted-foreground">
                      {approvalQuestion(approval.request, agentNameOf(approval.request.agentId))}
                    </p>
                    <p
                      data-exec-approval-command={approval.id}
                      className={cn(
                        "mt-1 max-h-24 touch-pan-x touch-pan-y touch-pinch-zoom overflow-auto overscroll-contain whitespace-pre-wrap break-words rounded bg-muted/40 px-2 py-1 text-muted-foreground",
                        approval.request.openCommand ? "text-xs leading-relaxed" : "font-mono text-[11px]",
                      )}
                    >
                      {approval.request.openCommand ? withMutedEscapes(command) : command}
                    </p>
                    <p className="mt-1 text-[11px] text-muted-foreground">
                      {expiredApprovalMessage(approval.expiredAtMs ?? approval.expiresAtMs)}
                    </p>
                    {sessionKey ? (
                      <div className="mt-2 flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            setOpen(false);
                            navigateInProject(`/chat/${sessionKey.replaceAll(":", "/")}`);
                          }}
                          className="inline-flex items-center gap-1 rounded-xl px-2 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                        >
                          <ExternalLink className="h-3 w-3" />
                          Open chat
                        </button>
                      </div>
                    ) : null}
                  </div>
                </div>
              </div>
            );
          })}
        </section>
        ) : null,
      )}
      {replyAlerts.length > 0 ? (
        <section className="border-b border-border" data-reply-alerts-section>
          {replyAlerts.map((alert) => {
            const sender = agentNameOf(alert.agentId) ?? "Agent";
            return (
              <div
                key={alert.chatId}
                data-reply-alert={alert.chatId}
                className="flex items-center gap-2 border-b border-border/50 px-4 py-2 transition-colors hover:bg-muted/40 last:border-b-0"
              >
                <button
                  type="button"
                  onClick={() => {
                    setReplyAlerts((current) => current.filter((entry) => entry.chatId !== alert.chatId));
                    setOpen(false);
                    navigateInProject(chatPathForSessionKey(alert.chatId), alert.projectId);
                  }}
                  className="-my-2 -ml-4 flex min-w-0 flex-1 items-center gap-2 self-stretch py-2 pl-4 text-left focus-visible:outline-offset-[-2px]"
                >
                  <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-success" />
                  <span className="flex-1 truncate text-xs text-foreground">{sender} replied</span>
                  <span className="shrink-0 text-[11px] text-muted-foreground">
                    {timeAgo(new Date(alert.ts).toISOString())}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setReplyAlerts((current) => current.filter((entry) => entry.chatId !== alert.chatId));
                  }}
                  className="shrink-0 rounded p-0.5 transition-colors hover:bg-muted"
                  aria-label="Dismiss"
                  title="Dismiss"
                >
                  <X aria-hidden="true" className="h-3 w-3 text-muted-foreground" />
                </button>
              </div>
            );
          })}
        </section>
      ) : null}
        </>
      ) : null}
      {!hasVisibleItems ? (
        <p data-testid="bell-inbox-empty" className="text-xs text-muted-foreground text-center py-8">
          {emptyTextForInboxPreset(activePreset, "pending")}
        </p>
      ) : (
        notificationGroups.map((group) => (
          <section key={group.key}>
            <div className="sticky top-0 z-10 flex items-center gap-2 border-b border-border bg-muted/90 px-4 py-1.5 backdrop-blur-sm">
              <FolderKanban className="h-3.5 w-3.5 shrink-0 text-brand-icon" />
              <span className="min-w-0 flex-1 truncate text-xs font-semibold text-foreground">
                {group.name}
              </span>
              {currentProjectId !== undefined && group.projectId === currentProjectId ? (
                <span className="text-[10px] font-medium text-brand-icon">Current</span>
              ) : null}
              <span className="text-[10px] tabular-nums text-muted-foreground">
                {group.requests.length + group.messages.length}
              </span>
            </div>
            {group.requests.length > 0 ? (
              <div className="border-b border-border">
                {group.requests.map((req) => {
                  // A notice: read only, no answer box (#880). Opening
                  // its source or dismissing it marks it read.
                  if (isNotice(req)) {
                    const urgent = isUrgentNotificationLevel(req.urgency);
                    return (
                      <div
                        key={req.id}
                        data-operator-notice={req.id}
                        className="px-4 py-3 border-b border-border/50"
                      >
                        <div className="flex items-start gap-2">
                          <span
                            className={`w-1.5 h-1.5 rounded-full shrink-0 mt-1.5 ${
                              req.unread
                                ? urgent
                                  ? "bg-destructive"
                                  : "bg-[hsl(var(--status-done))]"
                                : "bg-muted-foreground/40"
                            }`}
                          />
                          <div className="flex-1 min-w-0">
                            {urgent && req.reason?.trim() ? (
                              <p
                                data-testid="operator-request-reason"
                                className="text-[11px] font-medium text-destructive mb-0.5 break-words"
                              >
                                Urgent: {req.reason.trim()}
                              </p>
                            ) : null}
                            <p className="text-xs text-foreground mb-0.5 whitespace-pre-wrap break-words">
                              <QuestionTitle text={req.question} />
                            </p>
                            <p className="text-[11px] text-muted-foreground">
                              {req.source.kind} · {timeAgo(req.createdAt)}
                            </p>
                            <button
                              type="button"
                              onClick={() => {
                                readNotices([req.id]);
                                void openOperatorRequestContext(req);
                              }}
                              disabled={openingRequestId === req.id}
                              className="mt-1 inline-flex items-center gap-1 rounded-xl border border-border bg-card px-2 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
                              title="Open the chat or job this notice came from"
                            >
                              <ExternalLink className="h-3 w-3" />
                              Open source
                            </button>
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              dismissNotice(req.id);
                            }}
                            className="shrink-0 p-0.5 rounded hover:bg-muted transition-colors"
                            title="Dismiss"
                          >
                            <X className="w-3 h-3 text-muted-foreground" />
                          </button>
                        </div>
                      </div>
                    );
                  }
                  // Critical repair nudge: open Help and send the repair
                  // request. It stays red because background services are down.
                  if (isSiteAssistNudge(req)) {
                    const action = req.action!;
                    return (
                      <div
                        key={req.id}
                        className="px-4 py-3 border-b border-border/50 bg-destructive/5"
                      >
                        <div className="flex items-start gap-2">
                          <span className="w-1.5 h-1.5 rounded-full bg-destructive shrink-0 mt-1.5" />
                          <div className="flex-1 min-w-0">
                            {isUrgentNotificationLevel(req.urgency) && req.reason?.trim() ? (
                              <p
                                data-testid="operator-request-reason"
                                className="text-[11px] font-medium text-destructive mb-0.5 break-words"
                              >
                                Urgent: {req.reason.trim()}
                              </p>
                            ) : null}
                            <p className="text-xs font-semibold text-foreground mb-0.5 whitespace-pre-wrap break-words">
                              <QuestionTitle text={req.question} />
                            </p>
                            <p className="text-[11px] text-muted-foreground">
                              {req.source.kind} · {timeAgo(req.createdAt)}
                            </p>
                            <button
                              type="button"
                              onClick={() => {
                                openSiteAssistNudge(req);
                              }}
                              disabled={openingRequestId === req.id}
                              className="mt-1.5 inline-flex items-center gap-1 rounded-xl border border-destructive/40 bg-destructive/10 px-2.5 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-destructive/20 disabled:opacity-50"
                              title="Open Help and send this repair request"
                            >
                              <MessageSquarePlus className="h-3 w-3" />
                              {action.label || "Fix with Arc"}
                            </button>
                          </div>
                          <button
                            onClick={() => {
                              void cancelRequest(req.id);
                            }}
                            className="shrink-0 p-0.5 rounded hover:bg-muted transition-colors"
                            title="Dismiss"
                          >
                            <X className="w-3 h-3 text-muted-foreground" />
                          </button>
                        </div>
                      </div>
                    );
                  }
                  if (isRestoreSettingsNudge(req)) {
                    const action = req.action!;
                    return (
                      <div
                        key={req.id}
                        className="border-b border-border/50 bg-destructive/5 px-4 py-3"
                      >
                        <div className="flex items-start gap-2">
                          <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-destructive" />
                          <div className="min-w-0 flex-1">
                            <p className="mb-0.5 whitespace-pre-wrap break-words text-xs font-semibold text-foreground">
                              <QuestionTitle text={req.question} />
                            </p>
                            <p className="text-[11px] text-muted-foreground">
                              {req.source.kind} · {timeAgo(req.createdAt)}
                            </p>
                            <button
                              type="button"
                              onClick={() => {
                                void restoreSettingsNudge(req);
                              }}
                              disabled={openingRequestId === req.id}
                              className="mt-1.5 inline-flex items-center gap-1 rounded-xl border border-destructive/40 bg-destructive/10 px-2.5 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-destructive/20 disabled:opacity-50"
                            >
                              <RotateCcw className="h-3 w-3" />
                              {action.label || "Restore my settings"}
                            </button>
                          </div>
                          <button
                            onClick={() => {
                              void cancelRequest(req.id);
                            }}
                            className="shrink-0 rounded p-0.5 transition-colors hover:bg-muted"
                            title="Dismiss"
                          >
                            <X className="h-3 w-3 text-muted-foreground" />
                          </button>
                        </div>
                      </div>
                    );
                  }
                  if (isOpenPathNudge(req)) {
                    const action = req.action!;
                    return (
                      <div
                        key={req.id}
                        className="border-b border-border/50 bg-destructive/5 px-4 py-3"
                      >
                        <div className="flex items-start gap-2">
                          <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-destructive" />
                          <div className="min-w-0 flex-1">
                            <p className="mb-0.5 whitespace-pre-wrap break-words text-xs font-semibold text-foreground">
                              <QuestionTitle text={req.question} />
                            </p>
                            <p className="text-[11px] text-muted-foreground">
                              {req.source.kind} · {timeAgo(req.createdAt)}
                            </p>
                            <button
                              type="button"
                              onClick={() => {
                                void openPathNudge(req);
                              }}
                              disabled={openingRequestId === req.id}
                              className="mt-1.5 inline-flex items-center gap-1 rounded-xl border border-destructive/40 bg-destructive/10 px-2.5 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-destructive/20 disabled:opacity-50"
                            >
                              <ExternalLink className="h-3 w-3" />
                              {action.label || "Open"}
                            </button>
                          </div>
                          <button
                            onClick={() => {
                              void cancelRequest(req.id);
                            }}
                            className="shrink-0 rounded p-0.5 transition-colors hover:bg-muted"
                            title="Dismiss"
                          >
                            <X className="h-3 w-3 text-muted-foreground" />
                          </button>
                        </div>
                      </div>
                    );
                  }
                  // Open-chat nudge: a one-click "open a chat and start this
                  // prompt" card (green/positive), no reply box.
                  if (isOpenChatNudge(req)) {
                    const action = req.action!;
                    return (
                      <div
                        key={req.id}
                        className="px-4 py-3 border-b border-border/50 bg-[hsl(var(--status-done))]/5"
                      >
                        <div className="flex items-start gap-2">
                          <span className="w-1.5 h-1.5 rounded-full bg-[hsl(var(--status-done))] shrink-0 mt-1.5" />
                          <div className="flex-1 min-w-0">
                            <p className="text-xs font-semibold text-foreground mb-0.5 whitespace-pre-wrap break-words">
                              <QuestionTitle text={req.question} />
                            </p>
                            <p className="text-[11px] text-muted-foreground">
                              {req.source.kind} · {timeAgo(req.createdAt)}
                            </p>
                            <button
                              type="button"
                              onClick={() => {
                                openChatNudge(req);
                              }}
                              disabled={openingRequestId === req.id}
                              className="mt-1.5 inline-flex items-center gap-1 rounded-xl border border-[hsl(var(--status-done))]/40 bg-[hsl(var(--status-done))]/10 px-2.5 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-[hsl(var(--status-done))]/20 disabled:opacity-50"
                              title="Open a chat and start this prompt"
                            >
                              <MessageSquarePlus className="h-3 w-3" />
                              {action.label || "Open chat"}
                            </button>
                          </div>
                          <button
                            onClick={() => {
                              void cancelRequest(req.id);
                            }}
                            className="shrink-0 p-0.5 rounded hover:bg-muted transition-colors"
                            title="Dismiss"
                          >
                            <X className="w-3 h-3 text-muted-foreground" />
                          </button>
                        </div>
                      </div>
                    );
                  }
                  const draft = replyDrafts[req.id] ?? "";
                  const sending = sendingReplyId === req.id;
                  return (
                    <div
                      key={req.id}
                      className="px-4 py-3 border-b border-border/50 bg-destructive/5"
                    >
                      <div className="flex items-start gap-2 mb-2">
                        <span className="w-1.5 h-1.5 rounded-full bg-destructive shrink-0 mt-1.5" />
                        <div className="flex-1 min-w-0">
                          {isUrgentNotificationLevel(req.urgency) && req.reason?.trim() ? (
                            <p
                              data-testid="operator-request-reason"
                              className="text-[11px] font-medium text-destructive mb-0.5 break-words"
                            >
                              Urgent: {req.reason.trim()}
                            </p>
                          ) : null}
                          <p className="text-xs font-semibold text-foreground mb-0.5 whitespace-pre-wrap break-words">
                            <QuestionTitle text={req.question} />
                          </p>
                          {/* The asker's own words: its recommendation and what happens with no answer. Text only. */}
                          {req.context?.trim() ? (
                            <QuestionContext
                              testId="operator-request-context"
                              text={req.context}
                              className="mb-0.5 text-xs text-foreground/80"
                            />
                          ) : null}
                          <p className="text-[11px] text-muted-foreground">
                            {req.source.kind} · {timeAgo(req.createdAt)}
                            {req.channels.length > 0 && ` · sent to ${req.channels.join(", ")}`}
                          </p>
                          <button
                            type="button"
                            onClick={() => {
                              void openOperatorRequestContext(req);
                            }}
                            disabled={openingRequestId === req.id}
                            className="mt-1 inline-flex items-center gap-1 rounded-xl border border-border bg-card px-2 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
                            title="Open the chat or job this request came from"
                          >
                            <ExternalLink className="h-3 w-3" />
                            Open source
                          </button>
                        </div>
                        <button
                          onClick={() => {
                            void cancelRequest(req.id);
                          }}
                          className="shrink-0 p-0.5 rounded hover:bg-muted transition-colors"
                          title="Dismiss"
                        >
                          <X className="w-3 h-3 text-muted-foreground" />
                        </button>
                      </div>
                      {/* The recommended answer first, the other choices, then "Explain more": the org pop-up's row. */}
                      <div className="mb-1.5">
                        <QuestionActions
                          density="compact"
                          testId="operator-request-actions"
                          options={req.options ?? []}
                          recommendation={req.recommendation ?? null}
                          disabled={sending}
                          onAnswer={(answer) => {
                            void respondToRequest(req.id, answer);
                          }}
                          explain={
                            req.explainable
                              ? { askedAt: isoMs(req.explainRequestedAt), ask: () => explainRequest(req.id) }
                              : null
                          }
                        />
                      </div>
                      <div className="flex items-center gap-1.5">
                        <input
                          type="text"
                          value={draft}
                          onChange={(e) =>
                            setReplyDrafts((prev) => ({ ...prev, [req.id]: e.target.value }))
                          }
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && !e.shiftKey) {
                              e.preventDefault();
                              void submitReply(req);
                            }
                          }}
                          placeholder="Type your reply..."
                          className="flex-1 rounded-xl border border-border bg-card px-2 py-1 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-primary/40"
                          disabled={sending}
                        />
                        <button
                          onClick={() => {
                            void submitReply(req);
                          }}
                          disabled={sending || !draft.trim()}
                          className="shrink-0 inline-flex items-center justify-center rounded-full bg-primary text-primary-foreground px-2 py-1 text-xs disabled:opacity-50 hover:bg-primary/90 transition-colors"
                          title="Send reply"
                        >
                          <Send className="w-3 h-3" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : null}
            {group.messages.map((msg) => {
              const isRead = msg.readBy.length > 0;
              // The row's main action is a real button and Dismiss its
              // sibling, never inside it: a role="button" row flattened
              // the Dismiss button out of the tree (dev-skills/accessibility).
              // The open button stretches over the row's left, top and
              // bottom padding; a press on what is left of the row (the
              // gap and the right padding) opens the chat too, as the
              // whole row did. A read message dims through the muted text
              // tone it already has, not opacity (ClearType, ruling 4).
              return (
                <div
                  key={msg.id}
                  data-operator-inbox-message
                  onClick={(e) => {
                    if (e.target === e.currentTarget) void openAlertChat(msg);
                  }}
                  className={cn(
                    "flex items-center gap-2 px-4 py-1.5 border-b border-border cursor-pointer transition-colors",
                    openingMessageId === msg.id ? "bg-accent" : "hover:bg-muted/40",
                  )}
                >
                  <button
                    type="button"
                    onClick={() => {
                      void openAlertChat(msg);
                    }}
                    className="-my-1.5 -ml-4 flex min-w-0 flex-1 items-center gap-2 self-stretch py-1.5 pl-4 text-left focus-visible:outline-offset-[-2px]"
                  >
                    {!isRead && (
                      <span aria-hidden="true" className="w-1.5 h-1.5 rounded-full bg-destructive shrink-0" />
                    )}
                    <span
                      className={cn(
                        "text-xs truncate flex-1",
                        isRead ? "text-muted-foreground" : "text-foreground",
                      )}
                    >
                      {msg.subject || msg.bodyPreview}
                    </span>
                    <span className="text-[11px] text-muted-foreground shrink-0">
                      {timeAgo(msg.sentAt)}
                    </span>
                  </button>
                  {!isRead && (
                    <button
                      type="button"
                      onClick={() => {
                        void markRead([msg.id]);
                      }}
                      className="shrink-0 p-0.5 rounded hover:bg-muted transition-colors"
                      aria-label="Dismiss"
                      title="Dismiss"
                    >
                      <X aria-hidden="true" className="w-3 h-3 text-muted-foreground" />
                    </button>
                  )}
                </div>
              );
            })}
          </section>
        ))
      )}
      {hasMore && loadMore ? (
        <div className="flex justify-center border-t border-border px-4 py-2.5">
          <button
            type="button"
            data-testid="bell-inbox-load-more"
            disabled={loadingMore}
            onClick={() => void loadMore()}
            className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1 text-[11px] font-semibold text-foreground hover:bg-accent disabled:opacity-50 cursor-pointer transition-colors"
          >
            {loadingMore ? "Loading…" : "Load more"}
          </button>
        </div>
      ) : null}
    </>
  );

  const activeList =
    inboxView === "others" && otherRequests.length > 0 ? (
      <WaitingOnOthersList requests={otherRequests} compact />
    ) : (
      list
    );

  if (phone) {
    return (
      <BellSheet
        open={open}
        onOpenChange={handleOpenChange}
        trigger={trigger}
        title="Operator Alerts"
        head={head}
        readouts={status?.readouts ?? []}
        onSheetOpenChange={status?.onSheetOpenChange}
      >
        {activeList}
      </BellSheet>
    );
  }

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      {/* 24rem is 384px, wider than the content box of a 390px phone: the
          panel sat edge to edge with its command text against the screen. The
          `min()` is the same shape the project selector's popover uses. */}
      <PopoverContent
        {...CORNER_POPUP_PLACEMENT}
        {...HEADER_POPOVER_MARKER}
        data-shell-corner=""
        // Programmatic focus elsewhere must not snap the open bell pop-up shut; real outside clicks still dismiss via pointerdown.
        onFocusOutside={(event) => event.preventDefault()}
        className="w-[min(24rem,calc(100vw-1rem))] p-0"
      >
        {head}
        <div className="h-[min(22rem,calc(100dvh-14rem))] overflow-y-auto">{activeList}</div>
      </PopoverContent>
    </Popover>
  );
}
