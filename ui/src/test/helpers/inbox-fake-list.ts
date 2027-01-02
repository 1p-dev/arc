/**
 * A fake `useInboxList` for the unified Inbox's tests: the Waiting rows a test sets, built by the real
 * `waitingRowOf`. Kept apart from the render harness: a `vi.mock` factory imports this file, and must not import the
 * components that import `useInboxList` (the import would wait on itself).
 *
 *   vi.mock("@/lib/inbox/useInboxList", async () => ({
 *     useInboxList: (await import("./helpers/inbox-fake-list")).useFakeInboxList,
 *   }));
 */
import { useSyncExternalStore } from "react";
import { vi } from "vitest";
import { waitingRowOf, type WaitingRow } from "@/lib/inbox/inbox-model";
import { INBOX_LOCAL_READ_KEY } from "@/components/inbox-unified/inbox-read-local";

type Request = Record<string, unknown> & { id: string };

let waitingRows: WaitingRow[] = [];
let othersRows: WaitingRow[] = [];
let loaded = true;
let error = "";
const listeners = new Set<() => void>();
const setView = vi.fn();
const refresh = vi.fn();
const loadMore = vi.fn(async () => undefined);
export const fakeDismiss = vi.fn(async (_row?: WaitingRow) => ({ ok: true }));
export const fakeUndoDismiss = vi.fn(async (_requestId?: string) => ({ ok: true }));

function build() {
  const rows = waitingRows;
  return {
    view: "waiting" as const,
    setView,
    rows,
    tags: [] as string[],
    selectedTag: null,
    setSelectedTag: vi.fn(),
    newCount: 0,
    showNew: vi.fn(),
    hasMore: false,
    loadMore,
    loading: false,
    loadingMore: false,
    error,
    refresh,
    reopen: vi.fn(),
    counts: { waiting: rows.length, others: othersRows.length, history: 0, unread: 0 },
    dismiss: fakeDismiss,
    undo: null,
    undoDismiss: fakeUndoDismiss,
    clearUndo: vi.fn(),
    findRow: (id: string) => {
      const row = rows.find((r) => r.id === id);
      if (row) return { row, from: "waiting" as const };
      const other = othersRows.find((r) => r.id === id);
      return other ? { row: other, from: "others" as const } : null;
    },
    now: Date.now(),
    loaded,
    waitingRows: rows,
    othersRows,
    historyRows: [],
  };
}

let state = build();

/** Sets the Inbox's Waiting entries (operator requests, as the gateway sends them). */
export function setInboxEntries(requests: Request[]): void {
  loaded = true;
  error = "";
  waitingRows = requests.map((req) => waitingRowOf(req as never, Date.now()));
  state = build();
  for (const listener of listeners) listener();
}

/** Sets the Waiting on others entries: asks to someone else, read only. */
export function setInboxOthers(requests: Request[]): void {
  othersRows = requests.map((req) => waitingRowOf(req as never, Date.now(), { forOthers: true }));
  state = build();
  for (const listener of listeners) listener();
}

/** The list before its first read has answered, or (with an error) after that read failed. */
export function setInboxNotRead(message = ""): void {
  loaded = false;
  error = message;
  state = build();
  for (const listener of listeners) listener();
}

export function resetFakeInboxList(): void {
  loaded = true;
  error = "";
  waitingRows = [];
  othersRows = [];
  state = build();
  setView.mockClear();
  refresh.mockClear();
  fakeDismiss.mockReset().mockResolvedValue({ ok: true });
  fakeUndoDismiss.mockReset().mockResolvedValue({ ok: true });
  try {
    globalThis.localStorage?.removeItem(INBOX_LOCAL_READ_KEY);
  } catch {
    /* ignore */
  }
}

/** Stands in for `useInboxList`: the same object until a test sets new entries. */
export function useFakeInboxList() {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => state,
    () => state,
  ) as unknown as import("@/lib/inbox/useInboxList").InboxListState;
}

