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
import { switchContactMode, useActiveContactMode } from "@/gateway/notificationsApi";
import { useAgentsMonitor } from "@/monitors/hooks";
import { assignInitialSessionProject } from "@/monitors/projects";
import { createChatKickoffSessionKey, navigateToChatKickoff } from "@/lib/chatKickoff";
import { chatPathForSessionKey } from "@/lib/chat-routes";
import { isNegativeMailboxAlert } from "@/lib/operator-alert-tone";
import { isUrgentNotificationLevel } from "@/lib/notification-level";
import { useProjectAwareNavigate, useSelectProjectForNavigation } from "@/hooks/useProjectAwareNavigate";
import { useProject } from "@/contexts/ProjectContext";
import { useSiteAssist } from "@/site-assist/SiteAssistContext";
import { useRefreshShares, useShareJoinRequests } from "@/components/sharing/useChatShares";
import type { InboxScope } from "@/gateway/inboxApi";
import { useInboxList, type InboxListState } from "@/lib/inbox/useInboxList";
import { closeInbox, useInboxPanelState } from "@/lib/inbox/inbox-open";
import { InboxSourcesContext, type InboxSourcesValue } from "./inbox-sources-context";
import {
  entryAction,
  entryNeedsYou,
  itemFromApproval,
  itemFromEntry,
  itemFromHistory,
  itemFromMail,
  itemFromReplyAlert,
  itemFromShareRequest,
  splitSections,
  type InboxListItem,
  type ReplyAlert,
} from "./inbox-items";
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
const MAX_REPLY_ALERTS = 20;
const SESSION_KEY_REGEX = /\bagent:[^\s)\],;]+/;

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
  const selectProjectForNavigation = useSelectProjectForNavigation();
  const { openWithPrompt } = useSiteAssist();
  const { enabled: projectsEnabled, ready: projectScopeReady, allProjects, scopeProjectId, lastProjectId } = useProject();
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
  const agentNameOf = useCallback(
    (agentId: string | null | undefined): string | undefined => {
      if (!agentId) return undefined;
      const agent = agentsState?.agents.find((entry) => entry.id === agentId);
      return agent?.name || agentId;
    },
    [agentsState],
  );

  // --- Routed reply alerts: chat pointers, never stored; opening the chat clears its alert ---
  const [replyAlerts, setReplyAlerts] = useState<ReplyAlert[]>([]);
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
    });
  }, [gateway, ring]);
  useEffect(() => {
    const pathname = location.pathname;
    setReplyAlerts((current) => {
      const next = current.filter((alert) => chatPathForSessionKey(alert.chatId) !== pathname);
      return next.length === current.length ? current : next;
    });
  }, [location.pathname]);

  // --- Sound switch (per browser, on unless turned off) ---
  const [sound, setSoundState] = useState<boolean>(() => readSoundPreference());
  soundRef.current = sound;
  const setSound = useCallback((on: boolean) => {
    setSoundState(on);
    writeSoundPreference(on);
  }, []);

  // --- Rows ---
  const now = list.now;
  const dismissedMail = useRef<Set<string>>(new Set());
  const unreadMail = useMemo(
    () => messages.filter((m) => m.readBy.length === 0 && !dismissedMail.current.has(m.id)),
    [messages],
  );
  const inboxItems = useMemo(() => {
    const items: InboxListItem[] = [];
    for (const row of list.waitingRows) items.push(itemFromEntry(row, now));
    for (const approval of approvals.overdue) items.push(itemFromApproval(approval, false, agentNameOf, now));
    for (const approval of approvals.expired ?? []) items.push(itemFromApproval(approval, true, agentNameOf, now));
    for (const request of shareJoinRequests) items.push(itemFromShareRequest(request, now));
    for (const message of unreadMail) items.push(itemFromMail(message, agentNameOf, now));
    for (const alert of replyAlerts) items.push(itemFromReplyAlert(alert, agentNameOf, now));
    return splitSections(items);
  }, [agentNameOf, approvals.expired, approvals.overdue, list.waitingRows, now, replyAlerts, shareJoinRequests, unreadMail]);
  const historyItems = useMemo(() => list.historyRows.map((row) => itemFromHistory(row, now)), [list.historyRows, now]);
  const othersItems = useMemo(() => list.othersRows.map((row) => itemFromEntry(row, now)), [list.othersRows, now]);

  // The count: Needs you only. Unknown (blank) only while nothing has been read and the read failed or is pending.
  const entriesKnown = list.loaded;
  const needsYouCount = entriesKnown || inboxItems.needsYou.length > 0 ? inboxItems.needsYou.length : null;

  // --- Arrivals: a new item shakes the tray (unless the Inbox is in view) and rings, as the bell did ---
  const seenIds = useRef<Set<string> | null>(null);
  useEffect(() => {
    const all = [...inboxItems.needsYou, ...inboxItems.updates];
    const ids = new Set(all.map((item) => item.id));
    const previous = seenIds.current;
    seenIds.current = ids;
    if (previous === null || !entriesKnown) return;
    const fresh = all.filter((item) => !previous.has(item.id));
    if (fresh.length === 0) return;
    const freshNeeds = fresh.filter((item) => inboxItems.needsYou.includes(item));
    if (freshNeeds.length > 0 && !lookingRef.current) flagFresh();
    // Something to act on rings the falling cue; an open-chat nudge, good news or a notice the rising one; an urgent
    // notice the falling one.
    const negative = fresh.some((item) => {
      const s = item.source;
      if (s.type === "entry") {
        const raw = s.row.raw as OperatorRequest | null | undefined;
        if (!entryNeedsYou(s.row)) return isUrgentNotificationLevel(raw?.urgency);
        return entryAction(raw)?.kind !== "open_chat";
      }
      if (s.type === "mail") return isNegativeMailboxAlert(s.message);
      return s.type === "approval" || s.type === "share";
    });
    ring(negative ? "negative" : "positive");
  }, [entriesKnown, flagFresh, inboxItems, ring]);

  // --- Notification mode (the top bar's two-way switch) ---
  const { active: activeMode, modes, refresh: refreshModes } = useActiveContactMode(gateway);
  useEffect(() => {
    if (activeMode?.modeId) rememberDayMode(activeMode.modeId);
  }, [activeMode?.modeId]);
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
  const [openingId, setOpeningId] = useState<string | null>(null);
  const sessionKeyCache = useRef<Map<string, string>>(new Map());

  const runAction = useCallback(
    async (req: OperatorRequest) => {
      const action = entryAction(req);
      if (!action || openingId) return;
      setOpeningId(req.id);
      if (action.kind === "restore_settings") {
        try {
          // The runtime claims and finishes the action itself; only it knows whether the restore was written.
          const result = await api.restoreSwappedSettings(req.id);
          if (result.ok) toast.success(result.message);
          else toast.error(result.message);
        } catch (error) {
          toast.error(error instanceof Error ? error.message : "Could not restore your settings.");
        } finally {
          setOpeningId(null);
        }
        return;
      }
      if (action.kind === "open_path" && (!action.path.startsWith("/") || action.path.startsWith("//"))) {
        setOpeningId(null);
        return;
      }
      let claimToken: string | undefined;
      let finalised = false;
      try {
        const claim = await api.claimOperatorRequestAction(req.id);
        claimToken = claim.claimToken; // secret-scan-ok -- short-lived action lease
        if (action.kind === "open_chat") {
          const projectId = action.projectId ?? req.projectId;
          const sessionKey = createChatKickoffSessionKey(action.agentId);
          if (projectId) await assignInitialSessionProject(gateway, sessionKey, projectId);
          // Consumed only once the target session is ready, before this browser moves on: the lease makes this
          // the single winning client across every open window.
          await api.finaliseOperatorRequestAction(req.id, claimToken);
          finalised = true;
          closeInbox();
          selectProjectForNavigation(projectId);
          navigateToChatKickoff(navigate, action.prompt, action.agentId, { sessionKey, hidden: action.hidden });
        } else if (action.kind === "site_assist") {
          await api.finaliseOperatorRequestAction(req.id, claimToken);
          finalised = true;
          closeInbox();
          openWithPrompt(action.prompt, { forceSend: true });
        } else if (action.kind === "open_path") {
          await api.finaliseOperatorRequestAction(req.id, claimToken);
          finalised = true;
          closeInbox();
          navigate(action.path);
        }
        list.refresh(false);
      } catch (error) {
        if (claimToken && !finalised) {
          await api.releaseOperatorRequestAction(req.id, claimToken).catch(() => {});
        }
        const fallback =
          action.kind === "open_chat" ? "Could not start the chat." : action.kind === "site_assist" ? "Could not open Help." : "Could not open this page.";
        toast.error(error instanceof Error ? error.message : fallback);
      } finally {
        setOpeningId(null);
      }
    },
    [api, gateway, list, navigate, openWithPrompt, openingId, selectProjectForNavigation],
  );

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
      if (openingId) return;
      setOpeningId(msg.id);
      try {
        dismissedMail.current.add(msg.id);
        await rawMarkRead([msg.id]).catch(() => {});
        const sessionKey = await resolveMailSessionKey(msg);
        closeInbox();
        if (sessionKey) navigateInProject(chatPathForSessionKey(sessionKey), msg.projectId);
        else navigateInProject(`/jobs/${encodeURIComponent(msg.jobId)}/team`, msg.projectId);
      } finally {
        setOpeningId(null);
      }
    },
    [navigateInProject, openingId, rawMarkRead, resolveMailSessionKey],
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
      openingId,
      openMail,
      openReply,
      openChat,
      goTo,
    }),
    [
      agentNameOf,
      approvals,
      flash,
      flashKey,
      goTo,
      historyItems,
      inboxItems,
      list,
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
