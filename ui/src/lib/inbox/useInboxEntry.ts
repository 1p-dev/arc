/**
 * One Inbox entry's own thread, kept current: read on open (and marked read), read again when the entry changes
 * (`arc.changed` for a question or session, as the list re-reads), when the reply the operator sent has its answer
 * (the reply run's `chat` final), and on a reconnect. Live arc's entry view did the same (inbox-entry.js).
 *
 * It also says whether the agent is working on a reply (`replyWork`, lib/inbox/reply-work), from the moment the reply
 * is accepted until its run ends, so the entry's conversation can show the chat's working sign.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useGateway } from "@/gateway/hooks";
import { useInboxApi, type InboxApi } from "@/gateway/inboxApi";
import type { OperatorInboxThreadResult } from "@/gateway/inbox-conversation-wire";
import { isEntrySettled } from "./inbox-entry-thread";
import { isInfoEntry, isUpdatedEntry, type InboxRequest } from "./inbox-model";
import { vaultRequestIdOf } from "./vault-request";
import { INBOX_REREAD_DELAY_MS } from "./useInboxList";
import {
  NO_REPLY_RUNS,
  REPLY_SIGN_CEILING_MS,
  agentRunSignal,
  chatActiveRunId,
  chatEndedRunId,
  dropRunsEndedBefore,
  anotherRunAhead,
  markReplyRunAhead,
  markReplyRunEnded,
  markReplyRunStarted,
  nextReplyWorkChangeAt,
  noteReplyRunWork,
  replyWorkOf,
  type ReplyRuns,
  type ReplyWork,
} from "./reply-work";

export type InboxEntrySources = {
  api: InboxApi;
  onArcChanged: (handler: (change: unknown) => void) => () => void;
  /** Chat events, for the reply run's end. */
  onChat: (handler: (event: unknown) => void) => () => void;
  /** Agent events, for the reply run's start (a queued reply waits for it). */
  onAgent?: (handler: (event: unknown) => void) => () => void;
  onStatus?: (handler: (status: string) => void) => () => void;
  /** The clock, for tests. */
  now?: () => number;
};

export type InboxEntryState = {
  thread: OperatorInboxThreadResult | null;
  loading: boolean;
  error: string;
  /** Read the entry again now. */
  refresh: () => Promise<void>;
  /**
   * A reply the server accepted: its run's end reads the entry again. With its session, one `sessions.active` read
   * says whether another run is ahead of it, which is the only case the sign says it waits its turn.
   */
  noteReplyRun: (runId: string, sessionKey?: string) => void;
  /** He marks the open entry unread (or, with false, that failed): nothing here reads it until he opens it again or writes. */
  keepUnread: (keep: boolean) => void;
  /** The agent is working on a reply sent here: its run is starting, waiting its turn, or running. */
  replyWork: ReplyWork | null;
};

function isRereadChange(change: unknown): boolean {
  if (!change || typeof change !== "object") return false;
  const c = change as { reason?: unknown; what?: unknown };
  return c.reason === "question" || c.what === "session";
}

function entryChatSessionKey(request: unknown): string {
  if (!request || typeof request !== "object") return "";
  const req = request as { replyTo?: unknown; source?: { sessionKey?: unknown } };
  const replyTo = typeof req.replyTo === "string" ? req.replyTo.trim() : "";
  if (replyTo) return replyTo.toLowerCase();
  const src = typeof req.source?.sessionKey === "string" ? req.source.sessionKey.trim() : "";
  return src.toLowerCase();
}

function chatEventSessionKey(event: unknown): string {
  if (!event || typeof event !== "object") return "";
  const key = (event as { sessionKey?: unknown }).sessionKey;
  return typeof key === "string" ? key.trim().toLowerCase() : "";
}

/** How many recently ended run ids are remembered, so a reply whose run ended before its accept came back shows nothing. */
const ENDED_RUNS_KEPT = 50;

export type InboxEntryParams = {
  entryId: string;
  allProjects: boolean;
  /** The server has marked an entry read (waiting or settled notice); the list reads again for the dot, badge and other views. */
  onRead?: (request?: InboxRequest) => void;
};

export function useInboxEntry(params: InboxEntryParams): InboxEntryState {
  const gw = useGateway();
  const api = useInboxApi();
  const sources = useMemo<InboxEntrySources>(
    () => ({
      api,
      onArcChanged: (handler) => gw.on("arc.changed", handler),
      onChat: (handler) => gw.on("chat", handler),
      onAgent: (handler) => gw.on("agent", handler),
      onStatus: typeof gw.onStatus === "function" ? (handler) => gw.onStatus(handler) : undefined,
    }),
    [api, gw],
  );
  return useInboxEntryFrom(sources, params);
}

export function useInboxEntryFrom(
  sources: InboxEntrySources,
  { entryId, allProjects, onRead }: InboxEntryParams,
): InboxEntryState {
  const { api, onArcChanged, onChat, onAgent, onStatus } = sources;
  const now = sources.now ?? Date.now;
  const nowRef = useRef(now);
  nowRef.current = now;
  const key = `${allProjects ? "all" : "project"}:${entryId}`;
  const [state, setState] = useState<{ key: string; thread: OperatorInboxThreadResult | null; loading: boolean; error: string }>(
    { key, thread: null, loading: true, error: "" },
  );
  const [runs, setRuns] = useState<{ key: string; runs: ReplyRuns }>({ key, runs: NO_REPLY_RUNS });
  // A new entry paints as loading in the same commit, never the last entry's thread (ui/AGENTS.md, derived state).
  let current = state;
  if (state.key !== key) {
    current = { key, thread: null, loading: true, error: "" };
    setState(current);
  }
  let currentRuns = runs;
  if (runs.key !== key) {
    currentRuns = { key, runs: NO_REPLY_RUNS };
    setRuns(currentRuns);
  }
  const onReadRef = useRef(onRead);
  onReadRef.current = onRead;
  const epoch = useRef(0);
  /** The entry whose first read since it was opened is in, and the agent's last reply seen in it (its time, "" for none). */
  const opened = useRef<{ key: string; reply: string } | null>(null);
  const markedRead = useRef<string | null>(null);
  /** The entry he marked unread while it is open. */
  const keptUnread = useRef<string | null>(null);
  const replyRuns = useRef(new Set<string>());
  const endedRuns = useRef(new Map<string, number>());
  // The runs the sign shows, for the event handlers.
  const runsRef = useRef<ReplyRuns>(currentRuns.runs);
  runsRef.current = currentRuns.runs;
  // The entry in view, so a read that comes back after another entry opened changes nothing.
  const keyRef = useRef(key);
  keyRef.current = key;
  // While "Explain more" is pending, re-read when the asking chat finishes a turn even if `arc.changed` was dropped.
  const explainPendingRef = useRef(false);
  const entrySessionRef = useRef("");
  const currentReq = current.thread?.request as { explainRequestedAt?: unknown } | null | undefined;
  explainPendingRef.current = Boolean(currentReq?.explainRequestedAt);
  entrySessionRef.current = entryChatSessionKey(current.thread?.request);

  const updateRuns = useCallback(
    (change: (runs: ReplyRuns) => ReplyRuns) => {
      setRuns((prev) => {
        const base = prev.key === key ? prev.runs : NO_REPLY_RUNS;
        const next = change(base);
        return next === base && prev.key === key ? prev : { key, runs: next };
      });
    },
    [key],
  );

  const noteEnded = useCallback((runId: string) => {
    const ended = endedRuns.current;
    ended.set(runId, nowRef.current());
    if (ended.size > ENDED_RUNS_KEPT) {
      const oldest = ended.keys().next().value;
      if (oldest !== undefined) ended.delete(oldest);
    }
  }, []);

  const refresh = useCallback(async () => {
    const mine = ++epoch.current;
    const startedAt = nowRef.current();
    const res = await api.thread(entryId, allProjects);
    if (mine !== epoch.current) return;
    if (!res.ok || !res.payload) {
      setState((prev) => (prev.key === key ? { ...prev, loading: false, error: res.message || "Could not load this entry." } : prev));
      return;
    }
    const thread = res.payload;
    setState((prev) => (prev.key === key ? { key, thread, loading: false, error: "" } : prev));
    // Opening an unread or updated entry reads it, once per open, and so does an edit or a reply that arrives while it
    // is open. One that only turns unread later was marked so by him ("Mark unread"), and a re-read must not undo that;
    // after his own press here (`keepUnread`), neither must an edit or a reply.
    const request = (thread.request ?? {}) as {
      unread?: unknown;
      updated?: boolean | null;
      updatedMark?: boolean | number | null;
      conversationState?: unknown;
      replyTurnRunId?: unknown;
      replyTurnAt?: unknown;
      agentRepliedAt?: unknown;
      readAt?: unknown;
    };
    const reply = typeof request.agentRepliedAt === "string" ? request.agentRepliedAt : "";
    const before = opened.current?.key === key ? opened.current : null;
    const newReply = before !== null && reply !== "" && reply !== before.reply;
    opened.current = { key, reply: reply || (before?.reply ?? "") };
    const unread = (before === null || newReply) && (thread.unread || request.unread === true);
    const edited = markedRead.current !== key && isUpdatedEntry(request);
    // Waiting Vault requests carry `noticeUnread = NULL` (`unread: false`) on the server, so opening one directly
    // (`openInbox(id)`, `/inbox/<id>`, or a Vault row without a runnable action) must still mark it read once.
    const vaultWaiting =
      before === null &&
      vaultRequestIdOf(request as InboxRequest) !== null &&
      !isEntrySettled(request as InboxRequest) &&
      !(typeof request.readAt === "string" && request.readAt);
    // Pending notices (including legacy action notices with noticeUnread = NULL) also mark read once on open so
    // show-once notices settle cleanly into History while staying entries stay pending.
    const pendingNotice = before === null && !isEntrySettled(request as InboxRequest) && isInfoEntry(request as InboxRequest);
    if (keptUnread.current !== key && (unread || edited || vaultWaiting || pendingNotice)) {
      markedRead.current = key;
      void api.markRead(entryId).then((read) => {
        if (read.ok) onReadRef.current?.(request as InboxRequest);
      });
    }
    // The server's word on a reply: still being answered after a reload or from another device (its run is tracked
    // from here, as running, since its start may have gone by), or answered (no run of it shows any more).
    const conversationState = thread.conversationState ?? request.conversationState;
    const hasHeldReplies = Array.isArray(thread.heldReplies) && thread.heldReplies.length > 0;
    const replyRunId = typeof request.replyTurnRunId === "string" ? request.replyTurnRunId.trim() : "";
    const replyAt = typeof request.replyTurnAt === "string" ? Date.parse(request.replyTurnAt) : NaN;
    updateRuns((prior) => {
      let next = dropRunsEndedBefore(prior, startedAt);
      if (
        hasHeldReplies ||
        conversationState === "not_delivered" ||
        conversationState === "refused" ||
        conversationState === "replied" ||
        conversationState === "no_reply_yet" ||
        conversationState === "no_reply"
      ) {
        next = NO_REPLY_RUNS;
      } else if (
        conversationState === "answering" &&
        replyRunId &&
        Number.isFinite(replyAt) &&
        !endedRuns.current.has(replyRunId)
      ) {
        next = noteReplyRunWork(next, replyRunId, replyAt, true);
      }
      return next;
    });
  }, [api, allProjects, entryId, key, updateRuns]);

  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  useEffect(() => {
    opened.current = null;
    markedRead.current = null;
    keptUnread.current = null;
    replyRuns.current.clear();
    endedRuns.current.clear();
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
      const runId = chatEndedRunId(event);
      if (runId) {
        noteEnded(runId);
        // A run the sign shows, taken from the server after a reload, brings its reply as one sent from here does.
        const shown = runsRef.current.has(runId);
        updateRuns((prior) => markReplyRunEnded(prior, runId, nowRef.current()));
        const explainTurnEnded =
          explainPendingRef.current &&
          entrySessionRef.current !== "" &&
          chatEventSessionKey(event) === entrySessionRef.current;
        if (replyRuns.current.delete(runId) || shown || explainTurnEnded) reread();
        return;
      }
      const active = chatActiveRunId(event);
      if (active) updateRuns((prior) => markReplyRunStarted(prior, active));
    });
    const offAgent = onAgent
      ? onAgent((event) => {
          const said = agentRunSignal(event);
          if (!said) return;
          if (said.signal === "started") {
            updateRuns((prior) => markReplyRunStarted(prior, said.runId));
          } else {
            noteEnded(said.runId);
            updateRuns((prior) => markReplyRunEnded(prior, said.runId, nowRef.current()));
          }
        })
      : () => {};
    const offStatus = onStatus
      ? onStatus((status) => {
          if (status === "connected") reread();
        })
      : () => {};
    return () => {
      if (timer) clearTimeout(timer);
      offArc();
      offChat();
      offAgent();
      offStatus();
    };
  }, [onArcChanged, onChat, onAgent, onStatus, noteEnded, updateRuns]);

  const keepUnread = useCallback(
    (keep: boolean) => {
      keptUnread.current = keep ? key : null;
    },
    [key],
  );

  const noteReplyRun = useCallback(
    (runId: string, sessionKey?: string) => {
      // He is back in the conversation: its next reply is read as it arrives.
      keptUnread.current = null;
      if (runId) {
        replyRuns.current.add(runId);
        // A run that already ended (a quick answer that beat the accept back) shows nothing.
        if (!endedRuns.current.has(runId)) updateRuns((prior) => noteReplyRunWork(prior, runId, nowRef.current()));
        // Is another run ahead of it on its session? A failed or unreadable answer leaves it unknown: the plain sign.
        const session = sessionKey?.trim();
        if (session) {
          const askedFor = key;
          void api.activeRuns().then((res) => {
            if (keyRef.current !== askedFor || !res.ok) return;
            const ahead = anotherRunAhead(res.payload, session, runId);
            if (ahead !== null) updateRuns((prior) => markReplyRunAhead(prior, runId, ahead));
          });
        }
      }
      void refreshRef.current();
    },
    [api, key, updateRuns],
  );

  // The sign changes with time alone at the waiting grace, the end hold and the ceiling: one timer for the next.
  const [, setTick] = useState(0);
  const shownRuns = currentRuns.runs;
  useEffect(() => {
    const at = nextReplyWorkChangeAt(shownRuns, nowRef.current());
    if (at === null) return;
    const timer = setTimeout(() => setTick((t) => t + 1), Math.min(Math.max(0, at - nowRef.current()) + 1, REPLY_SIGN_CEILING_MS));
    return () => clearTimeout(timer);
  });
  const replyWork = replyWorkOf(shownRuns, now());

  return { thread: current.thread, loading: current.loading, error: current.error, refresh, noteReplyRun, keepUnread, replyWork };
}
