import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import type { GatewayClient } from "@/gateway/client";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import type { SessionIndexRow } from "@/gateway/jobsApi";
import { useVisiblePolling } from "@/gateway/useVisiblePolling";
import { chatPreview, type ChatPreviewSource } from "@/lib/chat-preview-text";

const ACTIVE_REFRESH_MS = 5_000;
const INDEX_BATCH_SIZE = 400;
const PREVIEW_BATCH_SIZE = 64;

export type TurnQueueHold = { key: string; reason: string; sinceMs: number };

export type TurnQueueWaiter = {
  class: "interactive" | "background";
  sessionKey?: string;
  lane?: string;
  runId?: string;
  enqueuedAtMs: number;
  position: number;
  priority?: boolean;
  operator?: boolean;
};

export type TurnQueueInfo = {
  budget: number | null;
  reservedInteractive: number;
  executing: { total: number; interactive: number; background: number };
  backgroundHeld: boolean;
  holds: TurnQueueHold[];
  waiting: TurnQueueWaiter[];
};

export type QueueResources = {
  state: "ok" | "elevated" | "high" | "critical";
  cpu: {
    percent: number | null;
    throttledPercent: number | null;
    cpuLimit: number | null;
    state: "ok" | "elevated" | "high" | null;
  };
  memory: { usedBytes: number; limitBytes: number | null; fraction: number | null };
  disk: { state: "ok" | "elevated" | "high" | "critical"; fraction: number | null } | null;
};

export type ActiveAgentRun = {
  sessionKey: string;
  sessionId: string;
  runId: string;
  agentId: string;
  projectId: string;
  startedAt: number;
  origin: "chat" | "agent";
};

export type ActiveConversationLine = {
  role: "user" | "assistant" | "tool" | "system" | "other";
  text: string;
  /**
   * Who the line really comes from. Set on `latestLine`, whose text is already
   * the readable preview: a job's event is stored as a user row, so the role
   * alone would call it the operator's.
   */
  source?: ChatPreviewSource;
};

export type ActiveAgentConversation = {
  sessionKey: string;
  sessionId: string;
  agentId: string;
  projectId: string;
  startedAt: number;
  runs: ActiveAgentRun[];
  session: SessionIndexRow | null;
  latestLine: ActiveConversationLine | null;
  /** True once a `sessions.preview` read for this chat has succeeded. */
  previewLoaded?: boolean;
  liveText: string | null;
  liveUpdatedAt: number | null;
};

type LiveLine = { text: string; at: number };

function chunks<T>(values: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let offset = 0; offset < values.length; offset += size) {
    result.push(values.slice(offset, offset + size));
  }
  return result;
}

async function fetchSessionRows(
  gateway: GatewayClient,
  sessionKeys: string[],
): Promise<Record<string, SessionIndexRow>> {
  const rows: Record<string, SessionIndexRow> = {};
  const responses = await Promise.all(
    chunks(sessionKeys, INDEX_BATCH_SIZE).map((batch) =>
      gateway.request("session_index.list", {
        sessionKeys: batch,
        limit: batch.length,
        slim: true,
        includeTotal: false,
      }),
    ),
  );
  for (const response of responses) {
    if (!response.ok || !response.payload) continue;
    const payload = response.payload as { sessions?: SessionIndexRow[] };
    for (const row of payload.sessions ?? []) rows[row.sessionKey] = row;
  }
  return rows;
}

async function fetchSessionPreviews(
  gateway: GatewayClient,
  sessionKeys: string[],
): Promise<Record<string, ActiveConversationLine[]>> {
  const previews: Record<string, ActiveConversationLine[]> = {};
  const batches = chunks(sessionKeys, PREVIEW_BATCH_SIZE);
  const settled = await Promise.allSettled(
    batches.map((batch) =>
      gateway.request("sessions.preview", { keys: batch, limit: 4, maxChars: 320 }),
    ),
  );
  for (let i = 0; i < settled.length; i += 1) {
    const outcome = settled[i];
    if (outcome.status !== "fulfilled") continue;
    const response = outcome.value;
    if (!response.ok || !response.payload) continue;
    const payload = response.payload as {
      previews?: Array<{ key: string; status?: string; items?: ActiveConversationLine[] }>;
    };
    const received = new Map<string, { status?: string; items?: ActiveConversationLine[] }>();
    for (const preview of payload.previews ?? []) received.set(preview.key, preview);
    for (const key of batches[i]) {
      const entry = received.get(key);
      if (entry?.status === "error") continue;
      previews[key] = entry?.items ?? [];
    }
    for (const [key, entry] of received) {
      if (entry.status === "error") continue;
      previews[key] = entry.items ?? [];
    }
  }
  return previews;
}

function readableLine(line: ActiveConversationLine | undefined): ActiveConversationLine | null {
  if (!line) return null;
  // A `sessions.preview` line: the runtime's own preview, whose answer marker survives only on a row it stamped.
  const { text, source } = chatPreview(line.text, { cardAnswers: line.role === "user" });
  return text ? { role: line.role, text, source } : null;
}

/**
 * The newest line a person can read, as its preview (`lib/chat-preview-text.ts`):
 * a control event becomes its summary, and a row with nothing human left in it
 * is passed over for the one before. A conversation turn first; another role
 * only when no turn reads.
 */
function latestConversationLine(lines: ActiveConversationLine[]): ActiveConversationLine | null {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (line?.role !== "user" && line?.role !== "assistant") continue;
    const readable = readableLine(line);
    if (readable) return readable;
  }
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const readable = readableLine(lines[index]);
    if (readable) return readable;
  }
  return null;
}

export function useActiveAgentConversations(): {
  conversations: ActiveAgentConversation[];
  queue: TurnQueueInfo | null;
  resources: QueueResources | null;
  loading: boolean;
  error: string | null;
  stoppingSessionKey: string | null;
  pausingQueue: boolean;
  refresh: () => Promise<void>;
  stopConversation: (conversation: ActiveAgentConversation) => Promise<void>;
  setQueuePaused: (paused: boolean) => Promise<void>;
} {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const [runs, setRuns] = useState<ActiveAgentRun[]>([]);
  const [queue, setQueue] = useState<TurnQueueInfo | null>(null);
  const [resources, setResources] = useState<QueueResources | null>(null);
  const [pausingQueue, setPausingQueue] = useState(false);
  const [rowsByKey, setRowsByKey] = useState<Record<string, SessionIndexRow>>({});
  const [previewsByKey, setPreviewsByKey] = useState<Record<string, ActiveConversationLine[]>>({});
  const [liveByKey, setLiveByKey] = useState<Record<string, LiveLine>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [stoppingSessionKey, setStoppingSessionKey] = useState<string | null>(null);
  const inFlightRef = useRef(false);
  const rerunPendingRef = useRef(false);
  const hasLoadedRef = useRef(false);
  const mountedRef = useRef(true);
  const activeKeysRef = useRef<Set<string>>(new Set());
  const enrichInFlightRef = useRef(false);
  const enrichPendingKeysRef = useRef<string[] | null>(null);
  const runsRef = useRef<ActiveAgentRun[]>([]);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const frameRef = useRef<number | null>(null);
  const pendingLiveRef = useRef<Record<string, LiveLine>>({});

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    runsRef.current = runs;
  }, [runs]);

  const enrichSessions = useCallback(async (sessionKeys: string[]) => {
    if (sessionKeys.length === 0) {
      enrichPendingKeysRef.current = null;
      setRowsByKey({});
      setPreviewsByKey({});
      return;
    }
    if (enrichInFlightRef.current) {
      enrichPendingKeysRef.current = sessionKeys;
      return;
    }
    enrichInFlightRef.current = true;
    enrichPendingKeysRef.current = null;
    try {
      const [rowsResult, previewsResult] = await Promise.allSettled([
        fetchSessionRows(gateway, sessionKeys),
        fetchSessionPreviews(gateway, sessionKeys),
      ]);
      if (!mountedRef.current) return;
      const activeSet = activeKeysRef.current;
      if (rowsResult.status === "fulfilled") {
        setRowsByKey((current) => {
          const next: Record<string, SessionIndexRow> = {};
          for (const [key, row] of Object.entries(current)) {
            if (activeSet.has(key)) next[key] = row;
          }
          for (const [key, row] of Object.entries(rowsResult.value)) {
            if (activeSet.has(key)) next[key] = row;
          }
          return next;
        });
      }
      if (previewsResult.status === "fulfilled") {
        setPreviewsByKey((current) => {
          const next: Record<string, ActiveConversationLine[]> = {};
          for (const [key, items] of Object.entries(current)) {
            if (activeSet.has(key)) next[key] = items;
          }
          for (const [key, items] of Object.entries(previewsResult.value)) {
            if (activeSet.has(key)) next[key] = items;
          }
          return next;
        });
      }
    } finally {
      enrichInFlightRef.current = false;
      const pending = enrichPendingKeysRef.current;
      enrichPendingKeysRef.current = null;
      if (mountedRef.current && pending && pending.length > 0) {
        void enrichSessions(pending);
      }
    }
  }, [gateway]);

  const refresh = useCallback(async () => {
    if (status !== "connected") {
      if (hasLoadedRef.current) {
        setError("Waiting for the runtime connection.");
      }
      return;
    }
    if (inFlightRef.current) {
      rerunPendingRef.current = true;
      return;
    }
    inFlightRef.current = true;
    rerunPendingRef.current = false;
    setError(null);
    try {
      const response = await gateway.request("sessions.active", {});
      if (!mountedRef.current) return;
      if (!response.ok || !response.payload) {
        throw new Error(response.error?.message ?? "Active conversations are unavailable.");
      }
      const payload = response.payload as {
        runs?: ActiveAgentRun[];
        queue?: TurnQueueInfo;
        resources?: QueueResources | null;
      };
      const nextRuns = Array.isArray(payload.runs) ? payload.runs : [];
      const nextQueue = payload.queue && typeof payload.queue === "object" ? payload.queue : null;
      const nextResources =
        payload.resources && typeof payload.resources === "object" ? payload.resources : null;
      const sessionKeys = [...new Set(nextRuns.map((run) => run.sessionKey).filter(Boolean))];
      const activeKeys = new Set(sessionKeys);
      activeKeysRef.current = activeKeys;

      // Commit the authoritative active-run list immediately so slow index or
      // transcript-preview reads never block or starve Running now.
      hasLoadedRef.current = true;
      setRuns(nextRuns);
      setQueue(nextQueue);
      setResources(nextResources);
      setLoading(false);
      setLiveByKey((current) =>
        Object.fromEntries(
          Object.entries(current).filter(([sessionKey]) => activeKeys.has(sessionKey)),
        ),
      );
      setRowsByKey((current) =>
        Object.fromEntries(
          Object.entries(current).filter(([sessionKey]) => activeKeys.has(sessionKey)),
        ),
      );
      setPreviewsByKey((current) =>
        Object.fromEntries(
          Object.entries(current).filter(([sessionKey]) => activeKeys.has(sessionKey)),
        ),
      );

      void enrichSessions(sessionKeys);
    } catch (caught) {
      if (!mountedRef.current) return;
      setError(caught instanceof Error ? caught.message : "Could not load active conversations.");
      setLoading(false);
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current && rerunPendingRef.current) {
        rerunPendingRef.current = false;
        if (!refreshTimerRef.current) {
          refreshTimerRef.current = setTimeout(() => {
            refreshTimerRef.current = null;
            void refresh();
          }, 250);
        }
      }
    }
  }, [enrichSessions, gateway, status]);

  const queueRefresh = useCallback((delay = 120) => {
    if (inFlightRef.current) {
      rerunPendingRef.current = true;
      return;
    }
    if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = null;
      void refresh();
    }, delay);
  }, [refresh]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useVisiblePolling(() => {
    void refresh();
  }, status === "connected", ACTIVE_REFRESH_MS);

  useEffect(() => {
    if (status !== "connected") return;
    const flushLiveText = () => {
      frameRef.current = null;
      const pending = pendingLiveRef.current;
      pendingLiveRef.current = {};
      setLiveByKey((current) => ({ ...current, ...pending }));
    };
    const onAgent = (raw: unknown) => {
      const event = raw as {
        sessionKey?: unknown;
        runId?: unknown;
        stream?: unknown;
        data?: { text?: unknown; phase?: unknown; fallbackPending?: unknown };
      };
      const sessionKey = typeof event.sessionKey === "string" ? event.sessionKey : "";
      const runId = typeof event.runId === "string" ? event.runId : "";
      if (event.stream === "assistant" && typeof event.data?.text === "string") {
        if (!runsRef.current.some((run) => run.runId === runId || run.sessionKey === sessionKey)) return;
        pendingLiveRef.current[sessionKey] = { text: event.data.text, at: Date.now() };
        if (frameRef.current === null) frameRef.current = requestAnimationFrame(flushLiveText);
        return;
      }
      if (event.stream === "lifecycle") {
        const phase = event.data?.phase;
        if (phase === "start" || phase === "end" || (phase === "error" && event.data?.fallbackPending !== true)) {
          queueRefresh();
        }
      }
    };
    const onChat = (raw: unknown) => {
      const event = raw as { state?: unknown };
      if (event.state === "aborted" || event.state === "final" || event.state === "error") {
        queueRefresh();
      }
    };
    const unsubscribeAgent = gateway.on("agent", onAgent);
    const unsubscribeChat = gateway.on("chat", onChat);
    const unsubscribeSessions = gateway.on("sessions.changed", () => queueRefresh());
    return () => {
      unsubscribeAgent();
      unsubscribeChat();
      unsubscribeSessions();
    };
  }, [gateway, queueRefresh, status]);

  useEffect(() => () => {
    if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
    if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
  }, []);

  const conversations = useMemo(() => {
    const grouped = new Map<string, ActiveAgentRun[]>();
    for (const run of runs) {
      const current = grouped.get(run.sessionKey) ?? [];
      current.push(run);
      grouped.set(run.sessionKey, current);
    }
    return [...grouped.entries()].map(([sessionKey, activeRuns]) => {
      const sortedRuns = [...activeRuns].sort((a, b) => a.startedAt - b.startedAt);
      const first = sortedRuns[0];
      const live = liveByKey[sessionKey] ?? null;
      const previewLoaded = Object.prototype.hasOwnProperty.call(previewsByKey, sessionKey);
      return {
        sessionKey,
        sessionId: first.sessionId,
        agentId: first.agentId,
        projectId: first.projectId,
        startedAt: first.startedAt,
        runs: sortedRuns,
        session: rowsByKey[sessionKey] ?? null,
        latestLine: latestConversationLine(previewsByKey[sessionKey] ?? []),
        previewLoaded,
        liveText: live?.text ?? null,
        liveUpdatedAt: live?.at ?? null,
      } satisfies ActiveAgentConversation;
    });
  }, [liveByKey, previewsByKey, rowsByKey, runs]);

  const stopConversation = useCallback(async (conversation: ActiveAgentConversation) => {
    setStoppingSessionKey(conversation.sessionKey);
    try {
      const responses = await Promise.all(
        conversation.runs.map((run) =>
          gateway.request("sessions.abort", { key: conversation.sessionKey, runId: run.runId }),
        ),
      );
      const failure = responses.find((response) => !response.ok);
      if (failure) throw new Error(failure.error?.message ?? "The agent could not be stopped.");
      setRuns((current) => current.filter((run) => run.sessionKey !== conversation.sessionKey));
      setLiveByKey((current) => {
        const next = { ...current };
        delete next[conversation.sessionKey];
        return next;
      });
      toast.success(conversation.runs.length > 1 ? "Agent runs stopped" : "Agent stopped");
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "The agent could not be stopped.");
    } finally {
      setStoppingSessionKey(null);
      queueRefresh(0);
    }
  }, [gateway, queueRefresh]);

  const setQueuePaused = useCallback(async (paused: boolean) => {
    setPausingQueue(true);
    try {
      const response = await gateway.request("queue.pause", { paused });
      if (!response.ok) {
        throw new Error(response.error?.message ?? "The queue state could not be changed.");
      }
      toast.success(paused ? "Background work paused" : "Background work resumed");
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "The queue state could not be changed.");
    } finally {
      setPausingQueue(false);
      queueRefresh(0);
    }
  }, [gateway, queueRefresh]);

  return {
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
  };
}
