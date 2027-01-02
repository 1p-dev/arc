import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useProject } from "@/contexts/ProjectContext";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { useInboxApi } from "@/gateway/inboxApi";
import { useProviderHealth, type SessionIndexRow } from "@/gateway/jobsApi";
import { providerHealthIndicatesSignedOut } from "@/gateway/providerUsage";
import { useEngramCoordinator } from "@/hooks/useEngramCoordinator";
import { usePickerProjectScope } from "@/hooks/usePickerProjectScope";
import { waitingRowOf, type WaitingRow } from "@/lib/inbox/inbox-model";
import { useMemorySystemsMonitor } from "@/monitors/hooks";
import {
  buildLocalSevenDayWindows,
  DEFAULT_BOARD_OPEN_LIMIT,
  fetchJournalBoard,
  fetchTodoSummaries,
  type JournalBoardResponse,
  type SessionTodoSummary,
} from "./board-api";
import type { BoardAttentionItem } from "./board-model";

const MIN_REFRESH_GAP_MS = 5_000;
const FALLBACK_POLL_MS = 60_000;
const SLOW_THRESHOLD_MS = 5_000;

export type BoardDataState = {
  board: JournalBoardResponse | null;
  todoSummaries: Record<string, SessionTodoSummary>;
  inboxWaiting: WaitingRow[];
  inboxHasMore: boolean;
  queuedTitles: Record<string, string>;
  loading: boolean;
  slow: boolean;
  boardError: string | null;
  stepsError: string | null;
  lastUpdatedAt: number | null;
  retry: () => void;
};

/** Single-flight board/steps/inbox reader, throttled to <=1 read / 5 s (trailing edge), 5 s slow notice, stale-keep. */
export function useBoardData(opts: { enabled: boolean; extraSessionKeys: readonly string[]; queuedSessionKeys: readonly string[]; forceAllProjects?: boolean }): BoardDataState {
  const { enabled, extraSessionKeys, queuedSessionKeys, forceAllProjects = false } = opts;
  const gateway = useGateway();
  const inboxApi = useInboxApi();
  const { status: gwStatus } = useGatewayStatus();
  const { enabled: projectsEnabled, ready, allProjects, scopeProjectId } = useProject();

  const projectParam = forceAllProjects || !projectsEnabled || allProjects || !scopeProjectId ? "all" : scopeProjectId;
  const { scope: inboxScope, scopeKey: inboxScopeKey } = usePickerProjectScope({ forceAllProjects, disabledFallback: "all" });

  const [trackedProject, setTrackedProject] = useState(projectParam);
  const [trackedInboxScope, setTrackedInboxScope] = useState(inboxScopeKey);
  const [board, setBoard] = useState<JournalBoardResponse | null>(null);
  const [todoSummaries, setTodoSummaries] = useState<Record<string, SessionTodoSummary>>({});
  const [inboxWaiting, setInboxWaiting] = useState<WaitingRow[]>([]);
  const [inboxHasMore, setInboxHasMore] = useState(false);
  const [queuedTitles, setQueuedTitles] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [slow, setSlow] = useState(false);
  const [boardError, setBoardError] = useState<string | null>(null);
  const [stepsError, setStepsError] = useState<string | null>(null);
  const [lastUpdatedAt, setLastUpdatedAt] = useState<number | null>(null);

  const inFlightRef = useRef(false);
  const rerunRef = useRef(false);
  const rerunImmediateRef = useRef(false);
  const mountedRef = useRef(true);
  const lastRunStartRef = useRef(0);
  const throttleTimerRef = useRef<number | null>(null);
  const runRefreshRef = useRef<() => Promise<void>>(async () => {});
  const projectRef = useRef(projectParam);
  const inboxScopeRef = useRef(inboxScopeKey);
  const extraKeysRef = useRef(extraSessionKeys);
  const queuedKeysRef = useRef(queuedSessionKeys);
  extraKeysRef.current = extraSessionKeys;
  queuedKeysRef.current = queuedSessionKeys;

  // Render-time scope reset so switching projects never paints one stale frame of the old project.
  if (trackedProject !== projectParam) {
    setTrackedProject(projectParam);
    setBoard(null); setTodoSummaries({}); setInboxWaiting([]); setInboxHasMore(false);
    setQueuedTitles({}); setBoardError(null); setStepsError(null); setSlow(false);
    setLastUpdatedAt(null); setLoading(true);
  }
  if (trackedInboxScope !== inboxScopeKey) {
    setTrackedInboxScope(inboxScopeKey);
    setInboxWaiting([]); setInboxHasMore(false);
  }

  useEffect(() => {
    if (projectRef.current !== projectParam || inboxScopeRef.current !== inboxScopeKey) {
      if (projectRef.current !== projectParam) lastRunStartRef.current = 0;
      projectRef.current = projectParam;
      inboxScopeRef.current = inboxScopeKey;
      if (throttleTimerRef.current !== null) { window.clearTimeout(throttleTimerRef.current); throttleTimerRef.current = null; }
      if (inFlightRef.current) { rerunRef.current = true; rerunImmediateRef.current = true; }
    }
  }, [inboxScopeKey, projectParam]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (throttleTimerRef.current !== null) window.clearTimeout(throttleTimerRef.current);
    };
  }, []);

  const runRefresh = useCallback(async () => {
    if (!enabled || !ready || gwStatus !== "connected") return;
    if (inFlightRef.current) { rerunRef.current = true; return; }
    inFlightRef.current = true;
    lastRunStartRef.current = Date.now();
    const requestedProject = projectParam;
    const requestedInboxScope = inboxScopeKey;
    const slowTimer = window.setTimeout(() => { if (mountedRef.current && inFlightRef.current) setSlow(true); }, SLOW_THRESHOLD_MS);

    try {
      // Fire inbox read independently so a slow Inbox never blocks the Board cards from painting.
      inboxApi.listPage({ view: "waiting", limit: 20, scope: inboxScope }).then((res) => {
        if (!mountedRef.current || projectRef.current !== requestedProject || inboxScopeRef.current !== requestedInboxScope || !res.ok) return;
        const now = Date.now();
        setInboxWaiting(res.requests.map((r) => waitingRowOf(r, now)).filter((r) => !r.isInfo));
        setInboxHasMore(Boolean(res.hasMore));
      }).catch(() => {});

      const days = buildLocalSevenDayWindows(Date.now());
      const nextBoard = await fetchJournalBoard(gateway, { project: requestedProject, days, openLimit: DEFAULT_BOARD_OPEN_LIMIT });
      if (!mountedRef.current || projectRef.current !== requestedProject) return;

      setBoard(nextBoard);
      setBoardError(null);
      setLoading(false);
      setLastUpdatedAt(Date.now());

      const keys = [
        ...nextBoard.open.map((c) => c.sessionKey).filter((k): k is string => typeof k === "string" && k.trim().length > 0),
        ...extraKeysRef.current,
      ];
      if (keys.length === 0) {
        setTodoSummaries({});
        setStepsError(null);
      } else {
        try {
          const nextSummaries = await fetchTodoSummaries(gateway, keys);
          if (!mountedRef.current || projectRef.current !== requestedProject) return;
          setTodoSummaries(nextSummaries);
          setStepsError(null);
        } catch (err) {
          if (!mountedRef.current || projectRef.current !== requestedProject) return;
          setStepsError(err instanceof Error ? err.message : "Step counts are temporarily unavailable.");
        }
      }

      const missingQueued = [...new Set(queuedKeysRef.current.filter(Boolean))];
      if (missingQueued.length > 0) {
        gateway
          .request("session_index.list", { sessionKeys: missingQueued, limit: missingQueued.length, slim: true, includeTotal: false })
          .then((res) => {
            if (!mountedRef.current || !res.ok || !res.payload) return;
            const rows = (res.payload as { sessions?: SessionIndexRow[] }).sessions ?? [];
            setQueuedTitles((prev) => {
              const next = { ...prev };
              for (const row of rows) {
                const t = row.title?.trim() || row.pinLabel?.trim() || row.firstText?.trim();
                if (t) next[row.sessionKey] = t;
              }
              return next;
            });
          })
          .catch(() => {});
      }
    } catch (err) {
      if (!mountedRef.current || projectRef.current !== requestedProject) return;
      setBoardError(err instanceof Error ? err.message : "Couldn't load the board.");
      setLoading(false);
    } finally {
      window.clearTimeout(slowTimer);
      inFlightRef.current = false;
      if (mountedRef.current) setSlow(false);
      if (rerunRef.current && mountedRef.current) {
        rerunRef.current = false;
        const immediate = rerunImmediateRef.current || projectRef.current !== requestedProject || inboxScopeRef.current !== requestedInboxScope;
        rerunImmediateRef.current = false;
        if (throttleTimerRef.current !== null) { window.clearTimeout(throttleTimerRef.current); throttleTimerRef.current = null; }
        if (immediate) { void runRefreshRef.current(); } else {
          const waitMs = Math.max(0, MIN_REFRESH_GAP_MS - (Date.now() - lastRunStartRef.current));
          throttleTimerRef.current = window.setTimeout(() => { throttleTimerRef.current = null; void runRefreshRef.current(); }, waitMs);
        }
      }
    }
  }, [enabled, ready, gwStatus, projectParam, inboxScope, inboxScopeKey, gateway, inboxApi]);

  runRefreshRef.current = runRefresh;

  const scheduleThrottled = useCallback(() => {
    if (document.hidden) return;
    if (inFlightRef.current) { rerunRef.current = true; return; }
    const waitMs = Math.max(0, MIN_REFRESH_GAP_MS - (Date.now() - lastRunStartRef.current));
    if (waitMs === 0) { void runRefreshRef.current(); return; }
    if (throttleTimerRef.current !== null) return;
    throttleTimerRef.current = window.setTimeout(() => { throttleTimerRef.current = null; void runRefreshRef.current(); }, waitMs);
  }, []);

  useEffect(() => {
    if (!enabled || !ready || gwStatus !== "connected") return;
    void runRefresh();
  }, [enabled, ready, gwStatus, projectParam, runRefresh]);

  useEffect(() => {
    if (!enabled || !ready || gwStatus !== "connected") return;
    const off = gateway.on("arc.changed", (payload: unknown) => {
      const r = payload && typeof payload === "object" ? (payload as { what?: unknown; reason?: unknown }) : null;
      if (!r || r.what === "journal" || r.what === "session" || r.reason === "question" || r.what === undefined) scheduleThrottled();
    });
    const pollId = window.setInterval(() => { if (!document.hidden) scheduleThrottled(); }, FALLBACK_POLL_MS);
    const onVis = () => { if (!document.hidden) scheduleThrottled(); };
    document.addEventListener("visibilitychange", onVis);
    return () => { off(); window.clearInterval(pollId); document.removeEventListener("visibilitychange", onVis); };
  }, [enabled, ready, gwStatus, gateway, scheduleThrottled]);

  const retry = useCallback(() => {
    setBoardError(null);
    if (!board) setLoading(true);
    void runRefreshRef.current();
  }, [board]);

  return { board, todoSummaries, inboxWaiting, inboxHasMore, queuedTitles, loading, slow, boardError, stepsError, lastUpdatedAt, retry };
}

/** Compact system-level attention rows from existing cached hooks (zero extra RPCs). */
export function useBoardSystemAlerts(): BoardAttentionItem[] {
  const { data: providerHealth } = useProviderHealth();
  const { data: engram, error: engramError, capable: engramCapable } = useEngramCoordinator(1);
  const { data: memorySystems } = useMemorySystemsMonitor();

  return useMemo(() => {
    const out: BoardAttentionItem[] = [];
    const dead = (providerHealth?.issues ?? []).filter(providerHealthIndicatesSignedOut);
    if (dead.length > 0) {
      const label = dead[0].accountSubject?.trim() || dead[0].label?.trim() || dead[0].provider;
      out.push({ id: "sys:dead-providers", tone: "danger", what: dead.length === 1 ? `Provider account signed out: ${label}` : `${dead.length} provider accounts signed out`, where: "Accounts", href: "/admin/accounts" });
    }
    if (engramCapable !== false) {
      const msg = engramError
        ? { id: "sys:engram-error", tone: "danger" as const, what: "Engram status is unavailable" }
        : engram?.settings.circuitDisabledAt !== null && engram
          ? { id: "sys:engram-locked", tone: "danger" as const, what: "Engram is safety-locked" }
          : engram?.pause.code === "runtime_unavailable"
            ? { id: "sys:engram-unavail", tone: "warning" as const, what: "Engram runtime is unavailable" }
            : engram && (engram.pause.code === "cooldown" || (engram.settings.cooldownUntil ?? 0) > Date.now())
              ? { id: "sys:engram-cooldown", tone: "warning" as const, what: "Engram is in safety cooldown" }
              : null;
      if (msg) out.push({ ...msg, where: "Memory", href: "/admin/engram" });
    }
    const now = Date.now();
    const faulted = (memorySystems?.systems ?? []).filter(
      (s) => (s.sleep_held_back_notes?.length ?? 0) > 0 || s.sleep_fault_category === "intake_safety" || Boolean(s.sleep_fault_at) || (typeof s.sleep_cooldown_until === "number" && s.sleep_cooldown_until > now),
    );
    if (faulted.length > 0) {
      const names = faulted.slice(0, 2).map((s) => s.title || s.slug).join(", ");
      const more = faulted.length > 2 ? ` +${faulted.length - 2}` : "";
      out.push({ id: "sys:memory-sleep", tone: "warning", what: faulted.length === 1 ? `Memory sleep needs attention: ${names}` : `${faulted.length} memory spaces need attention (${names}${more})`, where: "Memory spaces", href: "/memory" });
    }
    return out;
  }, [providerHealth, engram, engramError, engramCapable, memorySystems]);
}
