import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useGateway } from "@/gateway/hooks";
import {
  useInboxApi,
  type InboxApi,
  type InboxCursor,
  type InboxListPage,
  type InboxRequestRow,
  type InboxScope,
} from "@/gateway/inboxApi";
import {
  DISMISS_UNDO_MS,
  createOrderTracker,
  filterByTag,
  historyRowOf,
  sortWaiting,
  tagFiltersOf,
  unreadCount,
  waitingRowOf,
  type HistoryRow,
  type InboxRequest,
  type WaitingRow,
} from "./inbox-model";

/**
 * The Inbox page's list data: Live arc's Inbox tab (runtime/assets/apps/arc-live/inbox.js) as a hook, with its reads,
 * paging, counts, dismiss and Undo, tag filter and live re-reads unchanged, and no markup. The page and the dialog
 * from a chat draw from the same hook.
 *
 * - Three views: Waiting, Waiting on others (`recipient: "others"`) and History. Every read fetches Waiting with
 *   counts, plus the other two (a full page of the one shown, one row of the other for its count), as the tab did.
 * - Scope: one project or all (`InboxScope`). A pretend project's test entries show only when the scope is that
 *   pretend project: the server decides, and this hook never asks for them (inboxApi `listPage`).
 * - Order: rows hold their places while the list is open; an entry whose ask changed moves up at the next opening
 *   (`reopen`), never under the pointer (inbox-model `createOrderTracker`).
 * - Held: while `hold` is true (the pointer over the list, focus in it, or someone typing on the page), the Waiting
 *   rows shown stay as they were and `newCount` says how many wait; `showNew()` lets them in (Frank, 23 Nov 2026:
 *   the screen never moves under someone typing or tapping). Others and History draw at once, as in Live arc.
 * - Live: an `arc.changed` for a question or a session re-reads after a short delay; a reconnect re-reads; ages and
 *   Due labels move on a clock.
 */

export const INBOX_PAGE_LIMIT = 24;
/** Live arc's re-read delay after an `arc.changed`, so a burst of changes is one read. */
export const INBOX_REREAD_DELAY_MS = 400;
/** Live arc's clock step: ages, Due labels and Answering → No reply yet move this often. */
export const INBOX_CLOCK_MS = 15_000;

export type InboxView = "waiting" | "others" | "history";

export type InboxUndo = { id: string; row: WaitingRow; until: number };

type ListBucket = { raw: InboxRequestRow[]; hasMore: boolean; cursor: InboxCursor | null };

const EMPTY_BUCKET: ListBucket = { raw: [], hasMore: false, cursor: null };

export type InboxListSources = {
  api: InboxApi;
  /** Calls `handler` on each `arc.changed`; returns the unsubscribe. */
  onArcChanged: (handler: (change: unknown) => void) => () => void;
  /** Calls `handler` on a connection status change; returns the unsubscribe. */
  onStatus?: (handler: (status: string) => void) => () => void;
};

export type InboxListOptions = {
  scope: InboxScope;
  /** True while the pointer is over the list, focus is inside it, or someone is typing on the page. */
  hold?: boolean;
  /** For tests; the clock otherwise. */
  now?: () => number;
};

function scopeKey(scope: InboxScope): string {
  return scope.allProjects ? "all" : `project:${scope.projectId ?? ""}`;
}

function isRereadChange(change: unknown): boolean {
  if (!change || typeof change !== "object") return false;
  const c = change as { reason?: unknown; what?: unknown };
  return c.reason === "question" || c.what === "session";
}

function mergeById(existing: InboxRequestRow[], more: InboxRequestRow[]): InboxRequestRow[] {
  const seen = new Set(existing.map((r) => r.id));
  const out = existing.slice();
  for (const r of more) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    out.push(r);
  }
  return out;
}

/** The hook over the live gateway. */
export function useInboxList(options: InboxListOptions) {
  const gw = useGateway();
  const api = useInboxApi();
  const sources = useMemo<InboxListSources>(
    () => ({
      api,
      onArcChanged: (handler) => gw.on("arc.changed", handler),
      onStatus: typeof gw.onStatus === "function" ? (handler) => gw.onStatus(handler) : undefined,
    }),
    [api, gw],
  );
  return useInboxListFrom(sources, options);
}

/** The hook over given sources: the gateway's in the app, fakes in tests. */
export function useInboxListFrom(sources: InboxListSources, options: InboxListOptions) {
  const { api, onArcChanged, onStatus } = sources;
  const clock = options.now ?? Date.now;
  const clockRef = useRef(clock);
  clockRef.current = clock;
  const key = scopeKey(options.scope);
  const scopeRef = useRef(options.scope);
  scopeRef.current = options.scope;

  const [view, setViewState] = useState<InboxView>("waiting");
  const viewRef = useRef<InboxView>("waiting");
  const [waiting, setWaiting] = useState<ListBucket>(EMPTY_BUCKET);
  const [others, setOthers] = useState<ListBucket>(EMPTY_BUCKET);
  const [history, setHistory] = useState<ListBucket>(EMPTY_BUCKET);
  const [waitingRows, setWaitingRows] = useState<WaitingRow[]>([]);
  const [othersCount, setOthersCount] = useState(0);
  const [historyCount, setHistoryCount] = useState<number | null>(null);
  const [serverUnread, setServerUnread] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");
  const [selectedTag, setSelectedTag] = useState("All");
  const [undo, setUndo] = useState<InboxUndo | null>(null);
  const [now, setNow] = useState(() => clock());
  /** True once a read of this scope has answered, so a count can tell "none" from "not read yet". */
  const [loaded, setLoaded] = useState(false);

  const tracker = useRef(createOrderTracker());
  const epoch = useRef(0);
  const waitingRawRef = useRef<InboxRequestRow[]>([]);
  const loadingMoreRef = useRef(false);
  const bucketsRef = useRef({ waiting, others, history });
  bucketsRef.current = { waiting, others, history };

  /** Rows for Waiting, in the tracker's order: re-sorted with bumps on `reopen`, held in place otherwise. */
  // A re-sort the person asked for (opening the list, switching to it, Undo) draws at once even while held, as
  // Live arc's `renderList(true)` does; a read that only arrived waits.
  const [applyNow, setApplyNow] = useState(false);
  const recomputeWaiting = useCallback((raw: InboxRequestRow[], at: number, reopen: boolean) => {
    waitingRawRef.current = raw;
    const rows = raw.map((req) => waitingRowOf(req as InboxRequest, at));
    setWaitingRows(reopen ? tracker.current.reopen(rows, at) : tracker.current.orderWhileOpen(rows, at));
    if (reopen) setApplyNow(true);
  }, []);

  const refresh = useCallback(
    async (reopen = false) => {
      const scope = scopeRef.current;
      if (!scope.allProjects && !scope.projectId) return;
      const mine = ++epoch.current;
      const active = viewRef.current;
      const shownBucket = bucketsRef.current[active];
      if (shownBucket.raw.length === 0) {
        setLoading(true);
        setError("");
      }
      let results: [InboxListPage, InboxListPage, InboxListPage];
      try {
        results = await Promise.all([
          api.listPage({ scope, view: "waiting", limit: INBOX_PAGE_LIMIT, includeCounts: true }),
          api.listPage({ scope, view: "history", limit: active === "history" ? INBOX_PAGE_LIMIT : 1, includeCounts: true }),
          api.listPage({
            scope,
            view: "waiting",
            recipient: "others",
            limit: active === "others" ? INBOX_PAGE_LIMIT : 1,
            includeCounts: true,
          }),
        ]);
      } catch {
        if (mine !== epoch.current) return;
        setLoading(false);
        setError("The inbox could not be read.");
        return;
      }
      if (mine !== epoch.current) return;
      const [waitRes, histRes, othersRes] = results;
      setLoading(false);
      if (waitRes.ok) setLoaded(true);
      const activeRes = active === "waiting" ? waitRes : active === "others" ? othersRes : histRes;
      if (!activeRes.ok) {
        setError(activeRes.message || "The inbox could not be read.");
        return;
      }
      setError("");
      const at = clockRef.current();
      setNow(at);
      if (waitRes.ok) {
        setWaiting({ raw: waitRes.requests, hasMore: waitRes.hasMore, cursor: waitRes.nextCursor });
        setServerUnread(typeof waitRes.counts?.unread === "number" ? waitRes.counts.unread : null);
        recomputeWaiting(waitRes.requests, at, reopen && active === "waiting");
      }
      if (histRes.ok) {
        if (active === "history") setHistory({ raw: histRes.requests, hasMore: histRes.hasMore, cursor: histRes.nextCursor });
        if (typeof histRes.counts?.total === "number") setHistoryCount(histRes.counts.total);
        else if (active === "history") setHistoryCount(histRes.requests.length);
      }
      if (othersRes.ok) {
        if (active === "others") setOthers({ raw: othersRes.requests, hasMore: othersRes.hasMore, cursor: othersRes.nextCursor });
        setOthersCount(typeof othersRes.counts?.total === "number" ? othersRes.counts.total : othersRes.requests.length);
      } else {
        setOthersCount(0);
        if (active === "others") setOthers(EMPTY_BUCKET);
      }
    },
    [api, recomputeWaiting],
  );

  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  // A new scope starts clean, as Live arc's `onProjectChange` does: lists, counts, tag, order and any Undo.
  useEffect(() => {
    epoch.current += 1;
    tracker.current.reset();
    waitingRawRef.current = [];
    bucketsRef.current = { waiting: EMPTY_BUCKET, others: EMPTY_BUCKET, history: EMPTY_BUCKET };
    setWaiting(EMPTY_BUCKET);
    setOthers(EMPTY_BUCKET);
    setHistory(EMPTY_BUCKET);
    setWaitingRows([]);
    setOthersCount(0);
    setHistoryCount(null);
    setServerUnread(null);
    setSelectedTag("All");
    setUndo(null);
    setError("");
    setLoaded(false);
    if (viewRef.current === "others") {
      viewRef.current = "waiting";
      setViewState("waiting");
    }
    void refreshRef.current(true);
  }, [key]);

  // Live re-reads: a question or session change (debounced), and a reconnect.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const off = onArcChanged((change) => {
      if (!isRereadChange(change) || timer) return;
      timer = setTimeout(() => {
        timer = null;
        void refreshRef.current(false);
      }, INBOX_REREAD_DELAY_MS);
    });
    const offStatus = onStatus
      ? onStatus((status) => {
          if (status === "connected") void refreshRef.current(false);
        })
      : () => {};
    return () => {
      off();
      offStatus();
      if (timer) clearTimeout(timer);
    };
  }, [onArcChanged, onStatus]);

  // The clock: ages, Due labels and the 10-minute Answering → No reply yet move without a read.
  useEffect(() => {
    const id = setInterval(() => {
      const at = clockRef.current();
      setNow(at);
      if (waitingRawRef.current.length) recomputeWaiting(waitingRawRef.current, at, false);
    }, INBOX_CLOCK_MS);
    return () => clearInterval(id);
  }, [recomputeWaiting]);

  /** Switch views: the tag resets, Waiting re-sorts with its bumps, and the list is read again. */
  const setView = useCallback((next: InboxView) => {
    if (next === viewRef.current) return;
    viewRef.current = next;
    setViewState(next);
    setSelectedTag("All");
    if (next === "waiting") {
      setWaitingRows((rows) => tracker.current.reopen(rows, clockRef.current()));
      setApplyNow(true);
    }
    void refreshRef.current(true);
  }, []);

  /** The list is opened again (the page shown, or back from an entry): bumps apply and the list is read. */
  const reopen = useCallback(() => {
    if (viewRef.current === "waiting") {
      setWaitingRows((rows) => tracker.current.reopen(rows, clockRef.current()));
      setApplyNow(true);
    }
    void refreshRef.current(true);
  }, []);

  const loadMore = useCallback(async () => {
    const active = viewRef.current;
    const bucket = bucketsRef.current[active];
    if (!bucket.cursor || loadingMoreRef.current) return;
    const mine = epoch.current;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    const res = await api.listPage({
      scope: scopeRef.current,
      view: active === "history" ? "history" : "waiting",
      ...(active === "others" ? { recipient: "others" as const } : {}),
      before: bucket.cursor,
      limit: INBOX_PAGE_LIMIT,
    });
    loadingMoreRef.current = false;
    setLoadingMore(false);
    if (mine !== epoch.current || !res.ok) return;
    const next: ListBucket = { raw: mergeById(bucket.raw, res.requests), hasMore: res.hasMore, cursor: res.nextCursor };
    if (active === "waiting") {
      setWaiting(next);
      recomputeWaiting(next.raw, clockRef.current(), false);
    } else if (active === "others") {
      setOthers(next);
    } else {
      setHistory(next);
    }
  }, [api, recomputeWaiting]);

  // --- Held Waiting rows (Live arc's `dom.held`, without the DOM) ---
  const liveWaiting = useMemo(() => filterByTag(waitingRows, selectedTag), [waitingRows, selectedTag]);
  const liveWaitingRef = useRef(liveWaiting);
  liveWaitingRef.current = liveWaiting;
  const [heldWaiting, setHeldWaiting] = useState<WaitingRow[]>(liveWaiting);
  if (applyNow) {
    setApplyNow(false);
    if (heldWaiting !== liveWaiting) setHeldWaiting(liveWaiting);
  }
  // Nothing is held until something is shown, so a first read under the pointer lands at once.
  const holding = Boolean(options.hold) && view === "waiting" && heldWaiting.length > 0;
  // Set at render time, not in an effect, so no frame shows the old rows once the hold ends.
  if (!holding && heldWaiting !== liveWaiting) setHeldWaiting(liveWaiting);
  const shownWaiting = holding ? heldWaiting : liveWaiting;
  const newCount = useMemo(() => {
    if (!holding) return 0;
    const shown = new Set(heldWaiting.map((r) => r.id));
    return liveWaiting.filter((r) => !shown.has(r.id)).length;
  }, [holding, heldWaiting, liveWaiting]);
  /** The "n new" pill: let what is held in now, whatever the pointer or focus. Later reads hold again. */
  const showNew = useCallback(() => setHeldWaiting(liveWaitingRef.current), []);

  /** Dismiss with Undo: the row leaves at once, held or not; `undo` keeps it until its window ends. */
  const dismiss = useCallback(
    async (row: WaitingRow) => {
      const res = await api.dismiss(row.id);
      if (!res.ok) return { ok: false, message: res.message };
      const keep = (r: { id: string }) => r.id !== row.id;
      waitingRawRef.current = waitingRawRef.current.filter(keep);
      const hadOther = bucketsRef.current.others.raw.some((r) => r.id === row.id);
      setWaiting((b) => ({ ...b, raw: b.raw.filter(keep) }));
      setWaitingRows((rows) => rows.filter(keep));
      setHeldWaiting((rows) => rows.filter(keep));
      if (hadOther) {
        setOthers((b) => ({ ...b, raw: b.raw.filter(keep) }));
        setOthersCount((n) => Math.max(0, n - 1));
      }
      tracker.current.forget(row.id);
      const untilRaw = (res.payload?.request as { dismissUndoUntil?: unknown } | undefined)?.dismissUndoUntil;
      const untilMs = typeof untilRaw === "string" ? Date.parse(untilRaw) : NaN;
      setUndo({ id: row.id, row, until: Number.isFinite(untilMs) ? untilMs : clockRef.current() + DISMISS_UNDO_MS });
      return { ok: true };
    },
    [api],
  );

  /** Undo a dismissal by id (or the latest): the entry comes back at the top of Waiting, then the list is read again. */
  const undoDismiss = useCallback(async (requestId?: string) => {
    const active = undo;
    const id = requestId ?? active?.id;
    if (!id) return { ok: false };
    const res = await api.undoDismiss(id);
    setUndo((cur) => (cur?.id === id ? null : cur));
    if (!res.ok) return { ok: false, message: res.message };
    const restored =
      (res.payload?.request as InboxRequestRow | undefined) ??
      (active?.id === id ? (active.row.raw as InboxRequestRow | undefined) : undefined);
    if (restored) {
      const raw = [restored, ...waitingRawRef.current.filter((r) => r.id !== restored.id)];
      setWaiting((b) => ({ ...b, raw }));
      recomputeWaiting(raw, clockRef.current(), true);
    }
    void refreshRef.current(true);
    return { ok: true };
  }, [api, recomputeWaiting, undo]);

  const clearUndo = useCallback(() => setUndo(null), []);

  const othersRows = useMemo(
    () => sortWaiting(others.raw.map((req) => waitingRowOf(req as InboxRequest, now, { forOthers: true }))),
    [others.raw, now],
  );
  const historyRows: HistoryRow[] = useMemo(
    () => history.raw.map((req) => historyRowOf(req as InboxRequest, now)),
    [history.raw, now],
  );

  const sourceRows: Array<WaitingRow | HistoryRow> =
    view === "waiting" ? waitingRows : view === "others" ? othersRows : historyRows;
  const tags = useMemo(() => tagFiltersOf(sourceRows), [sourceRows]);
  const rows: Array<WaitingRow | HistoryRow> =
    view === "waiting"
      ? shownWaiting
      : view === "others"
        ? filterByTag(othersRows, selectedTag)
        : filterByTag(historyRows, selectedTag);
  const shownBucket = view === "waiting" ? waiting : view === "others" ? others : history;

  /** The unread count for the sidebar row: the server's when Waiting has more pages than shown, else the rows'. */
  const unread = waiting.hasMore && serverUnread !== null ? serverUnread : unreadCount(waitingRows);

  /** Find a row by id in any list (a deep link, or the open entry's latest row). */
  const findRow = useCallback(
    (id: string): { row: WaitingRow | HistoryRow; from: InboxView } | null => {
      const w = waitingRows.find((r) => r.id === id);
      if (w) return { row: w, from: "waiting" };
      const o = othersRows.find((r) => r.id === id);
      if (o) return { row: o, from: "others" };
      const hrow = historyRows.find((r) => r.id === id);
      if (hrow) return { row: hrow, from: "history" };
      return null;
    },
    [waitingRows, othersRows, historyRows],
  );

  return {
    view,
    setView,
    rows,
    tags,
    selectedTag,
    setSelectedTag,
    newCount,
    showNew,
    hasMore: shownBucket.hasMore,
    loadMore,
    loading,
    loadingMore,
    error,
    refresh,
    reopen,
    counts: {
      waiting: waitingRows.length,
      others: othersCount,
      history: historyCount,
      unread,
    },
    dismiss,
    undo,
    undoDismiss,
    clearUndo,
    findRow,
    now,
    loaded,
    /** Every Waiting row, in order, unfiltered and unheld, for a reader that merges them with other kinds. */
    waitingRows,
    othersRows,
    historyRows,
  };
}

export type InboxListState = ReturnType<typeof useInboxListFrom>;
