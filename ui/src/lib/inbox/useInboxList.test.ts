/**
 * @vitest-environment jsdom
 */
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { createInboxApi, type InboxRequestRow, type InboxScope } from "@/gateway/inboxApi";
import { INBOX_REREAD_DELAY_MS, useInboxListFrom, type InboxListSources } from "./useInboxList";

const NOW = Date.parse("2026-12-16T12:00:00Z");
const MIN = 60_000;

function entry(id: string, extra: Record<string, unknown> = {}): InboxRequestRow {
  return {
    id,
    question: `Question ${id}?`,
    status: "pending",
    urgency: "normal",
    priority: "normal",
    inboxKind: "question",
    expectReply: true,
    tags: ["kind:question", "project:p1"],
    source: { kind: "agent", agentId: "ada", displayName: "Ada", sessionKey: "agent:ada:main" },
    createdAt: new Date(NOW - 10 * MIN).toISOString(),
    updatedAt: new Date(NOW - 5 * MIN).toISOString(),
    ...extra,
  };
}

type Lists = {
  waiting: InboxRequestRow[];
  others: InboxRequestRow[];
  history: InboxRequestRow[];
  waitingHasMore?: boolean;
  unread?: number;
};

function rig(initial: Lists) {
  const lists: Lists = { ...initial };
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const arcHandlers = new Set<(change: unknown) => void>();
  const pages: Record<string, InboxRequestRow[]> = {};
  const request = vi.fn(async (method: string, params: Record<string, unknown>) => {
    calls.push({ method, params });
    if (method === "operator.inboxList" || method === "operator.inboxListAll") {
      if (params.before) {
        const more = pages[String((params.before as { id: string }).id)] ?? [];
        return { ok: true, payload: { requests: more, hasMore: false, nextCursor: null } };
      }
      const rows =
        params.recipient === "others" ? lists.others : params.view === "history" ? lists.history : lists.waiting;
      const limited = rows.slice(0, Number(params.limit ?? rows.length));
      const isWaiting = params.view === "waiting" && params.recipient !== "others";
      const hasMore = isWaiting ? lists.waitingHasMore === true : rows.length > limited.length;
      return {
        ok: true,
        payload: {
          requests: limited,
          hasMore,
          nextCursor: hasMore && limited.length ? { createdAt: "c", id: limited[limited.length - 1].id } : null,
          counts: { total: rows.length, ...(isWaiting && typeof lists.unread === "number" ? { unread: lists.unread } : {}) },
        },
      };
    }
    if (method === "operator.dismissRequest") {
      return { ok: true, payload: { ok: true, request: { id: params.requestId, dismissUndoUntil: new Date(NOW + 10_000).toISOString() } } };
    }
    if (method === "operator.undoDismiss") {
      const back = entry(String(params.requestId));
      return { ok: true, payload: { ok: true, request: back } };
    }
    return { ok: true, payload: {} };
  });
  const sources: InboxListSources = {
    api: createInboxApi(request),
    onArcChanged: (handler) => {
      arcHandlers.add(handler);
      return () => arcHandlers.delete(handler);
    },
  };
  const fire = (change: unknown) => arcHandlers.forEach((h) => h(change));
  const reads = () => calls.filter((c) => c.method.startsWith("operator.inboxList"));
  return { lists, calls, sources, fire, reads, pages };
}

const P1: InboxScope = { allProjects: false, projectId: "p1" };

describe("useInboxList", () => {
  it("reads Waiting with counts plus the other two views, for one project, and shows Waiting by priority", async () => {
    const r = rig({
      waiting: [entry("a"), entry("b", { priority: "high" })],
      others: [entry("o1", { tags: ["recipient:other"] })],
      history: [entry("h1", { status: "answered", answer: "Yes", answeredAt: new Date(NOW - MIN).toISOString() })],
    });
    const { result } = renderHook(() => useInboxListFrom(r.sources, { scope: P1, now: () => NOW }));
    await waitFor(() => expect(result.current.rows.length).toBe(2));

    expect(result.current.rows.map((row) => row.id)).toEqual(["b", "a"]);
    expect(result.current.counts).toMatchObject({ waiting: 2, others: 1, history: 1 });
    expect(r.reads().map((c) => [c.method, c.params.view, c.params.recipient ?? null, c.params.limit])).toEqual([
      ["operator.inboxList", "waiting", null, 24],
      ["operator.inboxList", "history", null, 1],
      ["operator.inboxList", "waiting", "others", 1],
    ]);
    for (const c of r.reads()) {
      expect(c.params.projectId).toBe("p1");
      expect(c.params).not.toHaveProperty("includePretend");
    }
  });

  it("reads every project with inboxListAll, and starts clean when the scope changes", async () => {
    const r = rig({ waiting: [entry("a")], others: [], history: [] });
    const { result, rerender } = renderHook(({ scope }) => useInboxListFrom(r.sources, { scope, now: () => NOW }), {
      initialProps: { scope: P1 },
    });
    await waitFor(() => expect(result.current.rows.length).toBe(1));
    act(() => result.current.setSelectedTag("question"));

    r.lists.waiting = [entry("x"), entry("y")];
    rerender({ scope: { allProjects: true, projectId: "p1" } });
    await waitFor(() => expect(result.current.rows.map((row) => row.id).sort()).toEqual(["x", "y"]));

    expect(result.current.selectedTag).toBe("All");
    const all = r.reads().filter((c) => c.method === "operator.inboxListAll");
    expect(all.length).toBe(3);
    for (const c of all) expect(c.params).not.toHaveProperty("projectId");
  });

  it("reads nothing with no project and not All projects", async () => {
    const r = rig({ waiting: [entry("a")], others: [], history: [] });
    renderHook(() => useInboxListFrom(r.sources, { scope: { allProjects: false, projectId: null }, now: () => NOW }));
    await new Promise((res) => setTimeout(res, 20));
    expect(r.reads()).toEqual([]);
  });

  it("re-reads once, after a short delay, on a burst of question or session changes, and ignores others", async () => {
    const r = rig({ waiting: [entry("a")], others: [], history: [] });
    const { result } = renderHook(() => useInboxListFrom(r.sources, { scope: P1, now: () => NOW }));
    await waitFor(() => expect(result.current.rows.length).toBe(1));
    const before = r.reads().length;

    r.lists.waiting = [entry("a"), entry("b")];
    act(() => {
      r.fire({ what: "journal" });
      r.fire({ reason: "question" });
      r.fire({ what: "session" });
      r.fire({ reason: "question" });
    });
    expect(r.reads().length).toBe(before);
    await waitFor(() => expect(result.current.rows.length).toBe(2), { timeout: INBOX_REREAD_DELAY_MS + 1000 });
    expect(r.reads().length).toBe(before + 3);
  });

  it("holds Waiting rows while the list is held, counts what waits, and lets it in from the pill or on release", async () => {
    const r = rig({ waiting: [entry("a"), entry("b")], others: [], history: [] });
    const { result, rerender } = renderHook(
      ({ hold }) => useInboxListFrom(r.sources, { scope: P1, hold, now: () => NOW }),
      { initialProps: { hold: false } },
    );
    await waitFor(() => expect(result.current.rows.length).toBe(2));
    rerender({ hold: true });

    r.lists.waiting = [entry("a"), entry("b"), entry("c", { priority: "high" })];
    await act(async () => {
      await result.current.refresh(false);
    });
    expect(result.current.rows.map((row) => row.id)).toEqual(["a", "b"]);
    expect(result.current.newCount).toBe(1);
    expect(result.current.counts.waiting).toBe(3);

    act(() => result.current.showNew());
    expect(result.current.rows.map((row) => row.id)).toEqual(["a", "b", "c"]);
    expect(result.current.newCount).toBe(0);

    // Still held: a later read holds again.
    r.lists.waiting = [entry("a"), entry("b"), entry("c", { priority: "high" }), entry("d")];
    await act(async () => {
      await result.current.refresh(false);
    });
    expect(result.current.rows.map((row) => row.id)).toEqual(["a", "b", "c"]);
    expect(result.current.newCount).toBe(1);

    rerender({ hold: false });
    expect(result.current.rows.map((row) => row.id)).toEqual(["a", "b", "c", "d"]);
  });

  it("keeps rows in place while open and moves a changed ask up at the next opening", async () => {
    const r = rig({ waiting: [entry("a", { priority: "high" }), entry("b")], others: [], history: [] });
    const { result } = renderHook(() => useInboxListFrom(r.sources, { scope: P1, now: () => NOW }));
    await waitFor(() => expect(result.current.rows.length).toBe(2));
    expect(result.current.rows.map((row) => row.id)).toEqual(["a", "b"]);

    r.lists.waiting = [entry("a", { priority: "high" }), entry("b", { question: "A new ask?", priority: "high" })];
    await act(async () => {
      await result.current.refresh(false);
    });
    expect(result.current.rows.map((row) => row.id)).toEqual(["a", "b"]);

    act(() => result.current.reopen());
    await waitFor(() => expect(result.current.rows.map((row) => row.id)).toEqual(["b", "a"]));
  });

  it("dismisses with Undo, even from a held list, and Undo brings the entry back", async () => {
    const r = rig({ waiting: [entry("a"), entry("b")], others: [], history: [] });
    const { result } = renderHook(() => useInboxListFrom(r.sources, { scope: P1, hold: true, now: () => NOW }));
    await waitFor(() => expect(result.current.rows.length).toBe(2));
    const row = result.current.findRow("a")!.row;

    r.lists.waiting = [entry("b")];
    await act(async () => {
      await result.current.dismiss(row as Parameters<typeof result.current.dismiss>[0]);
    });
    expect(result.current.rows.map((x) => x.id)).toEqual(["b"]);
    expect(result.current.undo?.id).toBe("a");
    expect(result.current.undo?.until).toBe(NOW + 10_000);
    expect(r.calls.some((c) => c.method === "operator.dismissRequest" && c.params.requestId === "a")).toBe(true);

    r.lists.waiting = [entry("a"), entry("b")];
    await act(async () => {
      await result.current.undoDismiss();
    });
    expect(result.current.undo).toBeNull();
    await waitFor(() => expect(result.current.rows.map((x) => x.id).sort()).toEqual(["a", "b"]));
  });

  it("undoes the first of two consecutive dismissals by id even from the render where it was pressed", async () => {
    const r = rig({ waiting: [entry("a"), entry("b"), entry("c")], others: [], history: [] });
    const { result } = renderHook(() => useInboxListFrom(r.sources, { scope: P1, now: () => NOW }));
    await waitFor(() => expect(result.current.rows.length).toBe(3));
    const rowA = result.current.findRow("a")!.row as Parameters<typeof result.current.dismiss>[0];
    const rowB = result.current.findRow("b")!.row as Parameters<typeof result.current.dismiss>[0];
    // Capture undoDismiss before dismissing `a`, matching a toast callback created in that render.
    const undoFromFirstRender = result.current.undoDismiss;

    r.lists.waiting = [entry("b"), entry("c")];
    await act(async () => {
      await result.current.dismiss(rowA);
    });
    r.lists.waiting = [entry("c")];
    await act(async () => {
      await result.current.dismiss(rowB);
    });
    expect(result.current.rows.map((x) => x.id)).toEqual(["c"]);

    // Undo the first dismissal (`a`) via its own id from the earlier render's closure.
    r.lists.waiting = [entry("a"), entry("c")];
    await act(async () => {
      await undoFromFirstRender("a");
    });
    expect(r.calls.filter((c) => c.method === "operator.undoDismiss")).toEqual([
      { method: "operator.undoDismiss", params: { requestId: "a" } },
    ]);
    await waitFor(() => expect(result.current.rows.map((x) => x.id).sort()).toEqual(["a", "c"]));
    expect(result.current.undo?.id).toBe("b");
  });

  it("pages with Load more without duplicates, and reads a full page of a view when it is shown", async () => {
    const r = rig({
      waiting: [entry("a"), entry("b")],
      waitingHasMore: true,
      unread: 7,
      others: [entry("o1", { tags: ["recipient:other"] })],
      history: [],
    });
    r.pages.b = [entry("b"), entry("c")];
    const { result } = renderHook(() => useInboxListFrom(r.sources, { scope: P1, now: () => NOW }));
    await waitFor(() => expect(result.current.rows.length).toBe(2));
    expect(result.current.hasMore).toBe(true);
    // More pages than shown: the sidebar's count is the server's.
    expect(result.current.counts.unread).toBe(7);

    await act(async () => {
      await result.current.loadMore();
    });
    expect(result.current.rows.map((x) => x.id)).toEqual(["a", "b", "c"]);

    act(() => result.current.setView("others"));
    await waitFor(() => expect(result.current.rows.map((x) => x.id)).toEqual(["o1"]));
    const othersRead = r.reads().filter((c) => c.params.recipient === "others").pop()!;
    expect(othersRead.params.limit).toBe(24);
  });
});
