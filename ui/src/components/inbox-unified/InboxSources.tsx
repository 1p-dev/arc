import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { useGateway } from "@/gateway/hooks";
import {
  useJobsApi,
  useOperatorInbox,
  type MailboxAlert,
  type OperatorRequest,
  type OperatorRequestAction,
  type Run,
} from "@/gateway/jobsApi";
import { useExecApprovals } from "@/gateway/execApprovals";
import { loadSessionIndexEntry } from "@/gateway/sessionIndexReadCache";
import { switchContactMode, useActiveContactMode } from "@/gateway/notificationsApi";
import { useAgentsMonitor } from "@/monitors/hooks";
import { chatPathForSessionKey } from "@/lib/chat-routes";
import { isNegativeMailboxAlert } from "@/lib/operator-alert-tone";
import { isUrgentNotificationLevel } from "@/lib/notification-level";
import { useProjectAwareNavigate } from "@/hooks/useProjectAwareNavigate";
import { useProject } from "@/contexts/ProjectContext";
import { useOperatorActionRunner } from "@/hooks/useOperatorActionRunner";
import { useRefreshShares, useShareJoinRequests } from "@/components/sharing/useChatShares";
import { useInboxApi, type InboxScope } from "@/gateway/inboxApi";
import { useInboxList, type InboxListState } from "@/lib/inbox/useInboxList";
import { closeInbox, useInboxPanelState } from "@/lib/inbox/inbox-open";
import { inboxBadgeOf } from "./inbox-badge";
import { InboxSourcesContext, type InboxSourcesValue } from "./inbox-sources-context";
import {
  entryAction,
  entryNeedsYou,
  itemFromApproval,
  itemFromEntry,
  itemFromHeldQueue,
  itemFromHistory,
  itemFromMail,
  itemFromReplyAlert,
  itemFromShareRequest,
  replyAlertDetails,
  splitSections,
  vaultRequestIdOf,
  type HeldQueueAlert,
  type InboxListItem,
  type ReplyAlert,
} from "./inbox-items";
import { useInboxVaultStatus } from "./inbox-vault-status";
import {
  addLocalReadId,
  approvalLocalReadKey,
  heldLocalReadKey,
  readLocalReadIds,
  removeLocalReadId,
  shareLocalReadKey,
} from "./inbox-read-local";
import { modeSwitchModel, readRememberedDayMode, rememberDayMode, type ModeSwitchModel } from "./inbox-mode";
import { playAlertSound, readSoundPreference, writeSoundPreference, type AlertTone } from "./inbox-sound";

/**
 * Everything the Inbox shows and does, read once for the whole app: the corner's tray icon (its count, its shake and
 * its sound), the panel, the phone's sheet and the page all draw from this one provider, so nothing is polled twice
 * and every place shows the same numbers.
 *
 * - Entries (questions, notices, information, Vault requests, action prompts) come from the inbox's own reads
 *   (`useInboxList`), scoped like the rest of the app (one project or all).
 * - The kinds that are not entries yet come from the sources the bell read, unchanged: command approvals and
 *   take-on cards (`useExecApprovals`, after their two minutes in the chat), share join requests, job mail
 *   (`useOperatorInbox`) and routed reply alerts (`notification.web.alert`).
 * - Their handlers are the bell's, moved here: action prompts keep the server's claim/finalise lease.
 */

const WEB_UI_ALERT_EVENT = "notification.web.alert";
const HELD_QUEUE_CHANGED_EVENT = "chat.queue.held.changed";
const MAX_REPLY_ALERTS = 20;
const SESSION_KEY_REGEX = /\bagent:[^\s)\],;]+/;

function parseHeldQueueAlerts(raw: unknown): HeldQueueAlert[] {
  if (!raw || typeof raw !== "object") return [];
  const list = (raw as { items?: unknown }).items;
  if (!Array.isArray(list)) return [];
  const out: HeldQueueAlert[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const sessionKey = typeof rec.sessionKey === "string" ? rec.sessionKey.trim() : "";
    const deliveryIssue = typeof rec.deliveryIssue === "string" ? rec.deliveryIssue.trim() : "";
    if (!sessionKey || !deliveryIssue) continue;
    out.push({
      sessionKey,
      ...(typeof rec.agentId === "string" && rec.agentId.trim() ? { agentId: rec.agentId.trim() } : {}),
      ...(typeof rec.chatTitle === "string" && rec.chatTitle.trim() ? { chatTitle: rec.chatTitle.trim() } : {}),
      ...(typeof rec.projectId === "string" && rec.projectId.trim() ? { projectId: rec.projectId.trim() } : {}),
      ...(typeof rec.projectName === "string" && rec.projectName.trim() ? { projectName: rec.projectName.trim() } : {}),
      heldCount: typeof rec.heldCount === "number" && Number.isFinite(rec.heldCount) ? rec.heldCount : 1,
      deliveryIssue,
      hasAttachments: rec.hasAttachments === true,
      updatedAt: typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt) ? rec.updatedAt : Date.now(),
    });
  }
  return out;
}

function sameHeldQueueAlerts(a: readonly HeldQueueAlert[], b: readonly HeldQueueAlert[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (
      x.sessionKey !== y.sessionKey ||
      x.agentId !== y.agentId ||
      x.chatTitle !== y.chatTitle ||
      x.projectId !== y.projectId ||
      x.projectName !== y.projectName ||
      x.heldCount !== y.heldCount ||
      x.deliveryIssue !== y.deliveryIssue ||
      x.hasAttachments !== y.hasAttachments ||
      x.updatedAt !== y.updatedAt
    ) {
      return false;
    }
  }
  return true;
}

const runPriority: Record<Run["status"], number> = {
  active: 5,
  pending: 4,
  planned: 3,
  done: 2,
  failed: 1,
  cancelled: 0,
};

function parseReplyAlertPayload(raw: unknown): ReplyAlert | null {
  if (!raw || typeof raw !== "object") return null;
  const payload = raw as { type?: unknown; kind?: unknown; chatId?: unknown; senderAgentId?: unknown; tags?: unknown; ts?: unknown };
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

function extractSessionKey(input?: string): string | null {
  if (!input) return null;
  const match = input.match(SESSION_KEY_REGEX);
  if (!match) return null;
  return match[0].replace(/[),.;]+$/, "");
}

export function InboxSourcesProvider({ children }: { children: ReactNode }) {
  const gateway = useGateway();
  const api = useJobsApi();
  const location = useLocation();
  const navigate = useNavigate();
  const navigateInProject = useProjectAwareNavigate();
  const { enabled: projectsEnabled, ready: projectScopeReady, allProjects, scopeProjectId, lastProjectId, projects } = useProject();
  const panel = useInboxPanelState();
  const onInboxPage = location.pathname === "/inbox" || location.pathname.startsWith("/inbox/");
  const looking = panel.open || onInboxPage;

  // One project or all, as the sidebar's picker says; with projects off, the last project.
  const scope = useMemo<InboxScope>(() => {
    if (!projectScopeReady) return { allProjects: false, projectId: null };
    if (projectsEnabled && allProjects) return { allProjects: true, projectId: null };
    return { allProjects: false, projectId: (projectsEnabled ? scopeProjectId : lastProjectId) ?? null };
  }, [allProjects, lastProjectId, projectScopeReady, projectsEnabled, scopeProjectId]);

  const list = useInboxList({ scope });
  const refreshList = list.refresh;
  const inboxApi = useInboxApi();
  const [localRead, setLocalRead] = useState<ReadonlySet<string>>(() => readLocalReadIds());
  const markLocalRead = useCallback((key: string) => {
    setLocalRead((current) => addLocalReadId(current, key));
  }, []);
  const unmarkLocalRead = useCallback((key: string) => {
    setLocalRead((current) => removeLocalReadId(current, key));
  }, []);
  const markEntryRead = useCallback(
    async (raw: OperatorRequest) => {
      const res = await inboxApi.markRead(raw.id);
      if (!res.ok) return;
      void refreshList(false);
    },
    [inboxApi, refreshList],
  );

  const { messages, markRead: rawMarkRead } = useOperatorInbox({
    includeRead: true,
    onlyInputNeeded: false,
    toOperatorOnly: true,
    onlyTaskFailureAlerts: false,
    limit: 20,
    offset: 0,
  });
  const approvals = useExecApprovals();
  const { requests: shareJoinRequests } = useShareJoinRequests();
  const refreshShares = useRefreshShares(null);
  const { data: agentsState } = useAgentsMonitor();
  // One name per agent everywhere in the Inbox: the agent's own name from the agents list, else the name the runtime
  // put on its inbox entries (`source.agentName`), else its id.
  const entryNames = useMemo(() => {
    const names = new Map<string, string>();
    for (const row of [...list.waitingRows, ...list.othersRows, ...list.historyRows]) {
      const source = (row.raw?.source ?? null) as { agentId?: unknown; agentName?: unknown } | null;
      if (typeof source?.agentId === "string" && typeof source.agentName === "string" && source.agentName.trim()) {
        names.set(source.agentId, source.agentName.trim());
      }
    }
    return names;
  }, [list.historyRows, list.othersRows, list.waitingRows]);
  const agentNameOf = useCallback(
    (agentId: string | null | undefined): string | undefined => {
      if (!agentId) return undefined;
      const own = agentsState?.agents.find((entry) => entry.id === agentId)?.name;
      return (own && own !== agentId ? own : undefined) ?? entryNames.get(agentId) ?? own ?? agentId;
    },
    [agentsState, entryNames],
  );
  // The sender as the app draws them everywhere: the agent's own entry (picture, name) when the agents list has it.
  const avatarOf = useCallback(
    (agentId: string | null | undefined) => {
      if (!agentId) return undefined;
      const agent = agentsState?.agents.find((entry) => entry.id === agentId);
      return { id: agentId, name: agentNameOf(agentId), identity: agent?.identity ?? null };
    },
    [agentNameOf, agentsState],
  );
  const projectNameOf = useCallback(
    (projectId: string | null | undefined): string | undefined =>
      projectId ? (projects ?? []).find((project) => project.id === projectId)?.name : undefined,
    [projects],
  );

  // A job's own title, for its mail rows (read once per job).
  const [jobTitles, setJobTitles] = useState<Record<string, string>>({});
  const asked = useRef<Set<string>>(new Set());

  // --- Routed reply alerts: chat pointers, never stored; opening the chat clears its alert ---
  const [replyAlerts, setReplyAlerts] = useState<ReplyAlert[]>([]);
  // --- Server-held failed composer queue alerts: read from SQLite via `chat.queue.held`, auto-cleared on retry/discard ---
  const [heldQueueAlerts, setHeldQueueAlerts] = useState<HeldQueueAlert[]>([]);
  const soundRef = useRef(true);
  const lookingRef = useRef(looking);
  lookingRef.current = looking;
  const [flashKey, setFlashKey] = useState(0);
  const [flash, setFlash] = useState(false);
  const flagFresh = useCallback(() => {
    setFlash(true);
    setFlashKey((k) => k + 1);
  }, []);
  useEffect(() => {
    if (looking) setFlash(false);
  }, [looking]);
  const ring = useCallback((tone: AlertTone) => {
    if (soundRef.current) void playAlertSound(tone);
  }, []);

  useEffect(() => {
    if (typeof gateway?.on !== "function") return;
    return gateway.on(WEB_UI_ALERT_EVENT, (raw: unknown) => {
      const alert = parseReplyAlertPayload(raw);
      if (!alert) return;
      setReplyAlerts((current) => [alert, ...current.filter((entry) => entry.chatId !== alert.chatId)].slice(0, MAX_REPLY_ALERTS));
      ring("positive");
      // The alert names only the chat: its name and the reply's first line come from the chat's catalogue row, read
      // once now, so the row keeps the reply it announced while the chat moves on. A failed read leaves "<agent> replied".
      void loadSessionIndexEntry(gateway, alert.chatId, { force: true })
        .then((row) => {
          const details = replyAlertDetails(row);
          if (!details.chatTitle && !details.preview) return;
          setReplyAlerts((current) =>
            current.map((entry) => (entry.chatId === alert.chatId && entry.ts === alert.ts ? { ...entry, ...details } : entry)),
          );
        })
        .catch(() => {});
    });
  }, [gateway, ring]);
  useEffect(() => {
    const pathname = location.pathname;
    setReplyAlerts((current) => {
      const next = current.filter((alert) => chatPathForSessionKey(alert.chatId) !== pathname);
      return next.length === current.length ? current : next;
    });
  }, [location.pathname]);

  useEffect(() => {
    if (!projectScopeReady || typeof gateway?.request !== "function") return;
    let active = true;
    const refreshHeld = () => {
      const reqParams = !scope.allProjects && scope.projectId ? { projectId: scope.projectId } : {};
      void gateway
        .request("chat.queue.held", reqParams)
        .then((res) => {
          if (!active || !res.ok) return;
          const next = parseHeldQueueAlerts(res.payload);
          setHeldQueueAlerts((current) => (sameHeldQueueAlerts(current, next) ? current : next));
        })
        .catch(() => {});
    };
    refreshHeld();
    const unsubEvent = typeof gateway.on === "function" ? gateway.on(HELD_QUEUE_CHANGED_EVENT, refreshHeld) : undefined;
    const unsubStatus =
      typeof gateway.onStatus === "function"
        ? gateway.onStatus((status) => {
            if (status === "connected") refreshHeld();
          })
        : undefined;
    return () => {
      active = false;
      unsubEvent?.();
      unsubStatus?.();
    };
  }, [gateway, projectScopeReady, scope.allProjects, scope.projectId]);

  // --- Sound switch (per browser, on unless turned off) ---
  const [sound, setSoundState] = useState<boolean>(() => readSoundPreference());
  soundRef.current = sound;
  const setSound = useCallback((on: boolean) => {
    setSoundState(on);
    writeSoundPreference(on);
  }, []);

  // --- Rows ---
  const now = list.now;
  const vaultStateOf = useInboxVaultStatus(list.waitingRows, gateway);
  // Mail leaves the list once opened (it is marked read), at once, before the mailbox is read again.
  const [openedMail, setOpenedMail] = useState<ReadonlySet<string>>(() => new Set());
  const unreadMail = useMemo(
    () => messages.filter((m) => m.readBy.length === 0 && !openedMail.has(m.id)),
    [messages, openedMail],
  );
  const inboxItems = useMemo(() => {
    const items: InboxListItem[] = [];
    for (const row of list.waitingRows) {
      const vaultRef = vaultRequestIdOf(row.raw);
      items.push(
        itemFromEntry(row, now, avatarOf, vaultRef ? vaultStateOf(vaultRef) : undefined),
      );
    }
    for (const approval of approvals.overdue) {
      items.push(
        itemFromApproval(
          approval,
          false,
          agentNameOf,
          now,
          avatarOf,
          localRead.has(approvalLocalReadKey(approval.id, approval.createdAtMs)),
        ),
      );
    }
    for (const approval of approvals.expired ?? []) items.push(itemFromApproval(approval, true, agentNameOf, now, avatarOf));
    for (const request of shareJoinRequests) {
      items.push(itemFromShareRequest(request, now, localRead.has(shareLocalReadKey(request.requestId, request.createdAt))));
    }
    for (const message of unreadMail) {
      items.push(itemFromMail(message, agentNameOf, now, { jobTitle: jobTitles[message.jobId], projectName: projectNameOf(message.projectId) }));
    }
    for (const alert of replyAlerts) items.push(itemFromReplyAlert(alert, agentNameOf, now, avatarOf));
    for (const held of heldQueueAlerts) {
      items.push(itemFromHeldQueue(held, agentNameOf, now, avatarOf, projectNameOf, localRead.has(heldLocalReadKey(held.sessionKey, held.updatedAt))));
    }
    return splitSections(items);
  }, [agentNameOf, approvals.expired, approvals.overdue, avatarOf, heldQueueAlerts, jobTitles, list.waitingRows, localRead, now, projectNameOf, replyAlerts, shareJoinRequests, unreadMail, vaultStateOf]);
  useEffect(() => {
    for (const message of unreadMail) {
      const jobId = message.jobId;
      if (!jobId || asked.current.has(jobId)) continue;
      asked.current.add(jobId);
      void api
        .getJob(jobId)
        .then((detail) => {
          const title = detail?.job.title?.trim();
          if (title) setJobTitles((current) => ({ ...current, [jobId]: title }));
        })
        .catch(() => {});
    }
  }, [api, unreadMail]);
  const historyItems = useMemo(() => list.historyRows.map((row) => itemFromHistory(row, now, avatarOf)), [avatarOf, list.historyRows, now]);
  const othersItems = useMemo(() => list.othersRows.map((row) => itemFromEntry(row, now, avatarOf)), [avatarOf, list.othersRows, now]);

  // The count: Needs you only. Unknown (blank) only while nothing has been read and the read failed or is pending.
  const entriesKnown = list.loaded;
  const needsYouCount = entriesKnown || inboxItems.needsYou.length > 0 ? inboxItems.needsYou.length : null;
  const badge = useMemo(() => inboxBadgeOf(inboxItems.needsYou), [inboxItems.needsYou]);

  // --- Arrivals: a new unread item shakes the tray (unless the Inbox is in view) and rings, as the bell did ---
  const seenIds = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (!entriesKnown) {
      // Wait for the scope's first read before recording a baseline (and reset across scope changes):
      // filling `seenIds` while loading leaves it empty so every existing row counts as a new arrival on load.
      seenIds.current = null;
      return;
    }
    const all = [...inboxItems.needsYou, ...inboxItems.updates];
    const ids = new Set(all.map((item) => item.id));
    const previous = seenIds.current;
    seenIds.current = ids;
    if (previous === null) return;
    const fresh = all.filter((item) => !previous.has(item.id) && item.unread !== false);
    if (fresh.length === 0) return;
    const freshNeeds = fresh.filter((item) => inboxItems.needsYou.includes(item));
    if (freshNeeds.length > 0 && !lookingRef.current) flagFresh();
    // Something to act on rings the falling cue; an open-chat nudge, good news or a notice the rising one; an urgent
    // notice the falling one.
    const negative = fresh.some((item) => {
      const s = item.source;
      if (s.type === "entry") {
        const raw = s.row.raw as OperatorRequest | null | undefined;
        if (!entryNeedsYou(s.row, s.vaultState)) return isUrgentNotificationLevel(raw?.urgency);
        return entryAction(raw)?.kind !== "open_chat";
      }
      if (s.type === "mail") return isNegativeMailboxAlert(s.message);
      return s.type === "approval" || s.type === "share" || s.type === "held";
    });
    ring(negative ? "negative" : "positive");
  }, [entriesKnown, flagFresh, inboxItems, ring]);

  // --- Notification mode (the top bar's mode switch) ---
  const { active: activeMode, modes, refresh: refreshModes } = useActiveContactMode(gateway);
  useEffect(() => {
    if (activeMode?.modeId) rememberDayMode(activeMode.modeId, modes);
  }, [activeMode?.modeId, modes]);
  const mode = useMemo(
    () => (modes.length > 0 || activeMode ? modeSwitchModel({ active: activeMode, modes, rememberedDayModeId: readRememberedDayMode() }) : null),
    [activeMode, modes],
  );
  const switchMode = useCallback(
    async (modeId: string) => {
      try {
        await switchContactMode(gateway, { modeId });
        await refreshModes();
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "Couldn't switch mode.");
      }
    },
    [gateway, refreshModes],
  );

  // --- Handlers, moved from the bell ---
  const [openingMailId, setOpeningMailId] = useState<string | null>(null);
  const sessionKeyCache = useRef<Map<string, string>>(new Map());

  // Action prompts run as the bell ran them, through the server's claim/finalise lease; the Inbox closes once one
  // has taken the operator somewhere, and the list reads again.
  const onActionOpened = useCallback(() => {
    closeInbox();
    list.refresh(false);
  }, [list]);
  const { runAction, openingRequestId } = useOperatorActionRunner({ onOpened: onActionOpened });
  const openingId = openingRequestId ?? openingMailId;

  const resolveMailSessionKey = useCallback(
    async (msg: MailboxAlert): Promise<string | null> => {
      const inline = msg.sessionKeyHint ?? extractSessionKey(msg.subject);
      if (inline) return inline;
      const cached = sessionKeyCache.current.get(msg.jobId);
      if (cached) return cached;
      const detail = await api.getJob(msg.jobId);
      if (!detail) return null;
      const fromReferencedRun = (msg.runIdHints ?? [])
        .map((runId) => detail.runs.find((run) => run.id === runId)?.coordinatorSessionKey)
        .find((key): key is string => Boolean(key));
      const bestRun = [...detail.runs]
        .sort((a, b) => runPriority[b.status] - runPriority[a.status] || b.order - a.order)
        .find((run) => Boolean(run.coordinatorSessionKey));
      const resolved =
        detail.job.createdBySession ?? fromReferencedRun ?? bestRun?.coordinatorSessionKey ?? detail.job.team.coordinator.sessionKey ?? null;
      if (resolved) sessionKeyCache.current.set(msg.jobId, resolved);
      return resolved;
    },
    [api],
  );

  const openMail = useCallback(
    async (msg: MailboxAlert) => {
      if (openingMailId) return;
      setOpeningMailId(msg.id);
      try {
        setOpenedMail((current) => new Set(current).add(msg.id));
        await rawMarkRead([msg.id]).catch(() => {});
        const sessionKey = await resolveMailSessionKey(msg);
        closeInbox();
        if (sessionKey) navigateInProject(chatPathForSessionKey(sessionKey), msg.projectId);
        else navigateInProject(`/jobs/${encodeURIComponent(msg.jobId)}/team`, msg.projectId);
      } finally {
        setOpeningMailId(null);
      }
    },
    [navigateInProject, openingMailId, rawMarkRead, resolveMailSessionKey],
  );

  const openReply = useCallback(
    (alert: ReplyAlert) => {
      setReplyAlerts((current) => current.filter((entry) => entry.chatId !== alert.chatId));
      closeInbox();
      navigateInProject(chatPathForSessionKey(alert.chatId), alert.projectId);
    },
    [navigateInProject],
  );

  const openChat = useCallback(
    (sessionKey: string, projectId?: string) => {
      closeInbox();
      navigateInProject(chatPathForSessionKey(sessionKey), projectId);
    },
    [navigateInProject],
  );

  const goTo = useCallback(
    (path: string) => {
      closeInbox();
      navigate(path);
    },
    [navigate],
  );

  const value = useMemo<InboxSourcesValue>(
    () => ({
      scope,
      list,
      needsYou: inboxItems.needsYou,
      updates: inboxItems.updates,
      historyItems,
      othersItems,
      needsYouCount,
      badge,
      flash,
      flashKey,
      sound,
      setSound,
      mode,
      switchMode,
      agentNameOf,
      approvals,
      refreshShares,
      runAction,
      markEntryRead,
      markLocalRead,
      unmarkLocalRead,
      openingId,
      openMail,
      openReply,
      openChat,
      goTo,
    }),
    [
      agentNameOf,
      approvals,
      badge,
      flash,
      flashKey,
      goTo,
      historyItems,
      inboxItems,
      list,
      markEntryRead,
      markLocalRead,
      unmarkLocalRead,
      mode,
      needsYouCount,
      openChat,
      openMail,
      openReply,
      openingId,
      othersItems,
      refreshShares,
      runAction,
      scope,
      setSound,
      sound,
      switchMode,
    ],
  );
  return <InboxSourcesContext.Provider value={value}>{children}</InboxSourcesContext.Provider>;
}
