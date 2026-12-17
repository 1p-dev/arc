/**
 * One Inbox entry's own thread, kept current: read on open (and marked read), read again when the entry changes
 * (`arc.changed` for a question or session, as the list re-reads), when the reply the operator sent has its answer
 * (the reply run's `chat` final), and on a reconnect. Live arc's entry view did the same (inbox-entry.js).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useGateway } from "@/gateway/hooks";
import { useInboxApi, type InboxApi } from "@/gateway/inboxApi";
import type { OperatorInboxThreadResult } from "@/gateway/inbox-conversation-wire";
import { isUpdatedEntry } from "./inbox-model";
import { INBOX_REREAD_DELAY_MS } from "./useInboxList";

export type InboxEntrySources = {
  api: InboxApi;
  onArcChanged: (handler: (change: unknown) => void) => () => void;
  /** Chat events, for the reply run's end. */
  onChat: (handler: (event: unknown) => void) => () => void;
  onStatus?: (handler: (status: string) => void) => () => void;
};

export type InboxEntryState = {
  thread: OperatorInboxThreadResult | null;
  loading: boolean;
  error: string;
  /** Read the entry again now. */
  refresh: () => Promise<void>;
  /** A reply the server accepted: its run's end reads the entry again. */
  noteReplyRun: (runId: string) => void;
};

function isRereadChange(change: unknown): boolean {
  if (!change || typeof change !== "object") return false;
  const c = change as { reason?: unknown; what?: unknown };
  return c.reason === "question" || c.what === "session";
}

function endedRunId(event: unknown): string | null {
  if (!event || typeof event !== "object") return null;
  const e = event as { runId?: unknown; state?: unknown };
  if (typeof e.runId !== "string") return null;
  return e.state === "final" || e.state === "aborted" || e.state === "error" ? e.runId : null;
}

export function useInboxEntry(params: { entryId: string; allProjects: boolean }): InboxEntryState {
  const gw = useGateway();
  const api = useInboxApi();
  const sources = useMemo<InboxEntrySources>(
    () => ({
      api,
      onArcChanged: (handler) => gw.on("arc.changed", handler),
      onChat: (handler) => gw.on("chat", handler),
      onStatus: typeof gw.onStatus === "function" ? (handler) => gw.onStatus(handler) : undefined,
    }),
    [api, gw],
  );
  return useInboxEntryFrom(sources, params);
}

export function useInboxEntryFrom(
  sources: InboxEntrySources,
  { entryId, allProjects }: { entryId: string; allProjects: boolean },
): InboxEntryState {
  const { api, onArcChanged, onChat, onStatus } = sources;
  const key = `${allProjects ? "all" : "project"}:${entryId}`;
  const [state, setState] = useState<{ key: string; thread: OperatorInboxThreadResult | null; loading: boolean; error: string }>(
    { key, thread: null, loading: true, error: "" },
  );
  // A new entry paints as loading in the same commit, never the last entry's thread (ui/AGENTS.md, derived state).
  let current = state;
  if (state.key !== key) {
    current = { key, thread: null, loading: true, error: "" };
    setState(current);
  }
  const epoch = useRef(0);
  const markedRead = useRef<string | null>(null);
  const replyRuns = useRef(new Set<string>());

  const refresh = useCallback(async () => {
    const mine = ++epoch.current;
    const res = await api.thread(entryId, allProjects);
    if (mine !== epoch.current) return;
    if (!res.ok || !res.payload) {
      setState((prev) => (prev.key === key ? { ...prev, loading: false, error: res.message || "Could not load this entry." } : prev));
      return;
    }
    const thread = res.payload;
    setState((prev) => (prev.key === key ? { key, thread, loading: false, error: "" } : prev));
    // Opening an unread or updated entry reads it, once per open.
    const request = (thread.request ?? {}) as { unread?: unknown; updated?: boolean | null; updatedMark?: boolean | number | null };
    if (markedRead.current !== key && (thread.unread || request.unread === true || isUpdatedEntry(request))) {
      markedRead.current = key;
      void api.markRead(entryId);
    }
  }, [api, allProjects, entryId, key]);

  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  useEffect(() => {
    markedRead.current = null;
    replyRuns.current.clear();
    void refreshRef.current();
  }, [key]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const reread = () => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        void refreshRef.current();
      }, INBOX_REREAD_DELAY_MS);
    };
    const offArc = onArcChanged((change) => {
      if (isRereadChange(change)) reread();
    });
    const offChat = onChat((event) => {
      const runId = endedRunId(event);
      if (runId && replyRuns.current.delete(runId)) reread();
    });
    const offStatus = onStatus
      ? onStatus((status) => {
          if (status === "connected") reread();
        })
      : () => {};
    return () => {
      if (timer) clearTimeout(timer);
      offArc();
      offChat();
      offStatus();
    };
  }, [onArcChanged, onChat, onStatus]);

  const noteReplyRun = useCallback((runId: string) => {
    if (runId) replyRuns.current.add(runId);
    void refreshRef.current();
  }, []);

  return { thread: current.thread, loading: current.loading, error: current.error, refresh, noteReplyRun };
}
