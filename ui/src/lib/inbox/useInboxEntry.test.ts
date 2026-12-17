/**
 * @vitest-environment jsdom
 */
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { createInboxApi } from "@/gateway/inboxApi";
import { INBOX_REREAD_DELAY_MS } from "./useInboxList";
import { useInboxEntryFrom, type InboxEntrySources } from "./useInboxEntry";

function rig(request: Record<string, unknown> = { id: "req-1", status: "pending", unread: true }) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const arc = new Set<(change: unknown) => void>();
  const chat = new Set<(event: unknown) => void>();
  let revision = 1;
  const api = createInboxApi(async (method, params) => {
    calls.push({ method, params });
    if (method === "operator.inboxThread" || method === "operator.inboxThreadAll") {
      return { ok: true, payload: { id: params.id, revision, unread: request.unread === true, body: null, messages: [], request: { ...request, id: params.id } } };
    }
    return { ok: true, payload: {} };
  });
  const sources: InboxEntrySources = {
    api,
    onArcChanged: (h) => (arc.add(h), () => arc.delete(h)),
    onChat: (h) => (chat.add(h), () => chat.delete(h)),
  };
  return {
    sources,
    calls,
    reads: () => calls.filter((c) => c.method.startsWith("operator.inboxThread")),
    bump: () => (revision += 1),
    emitArc: (change: unknown) => arc.forEach((h) => h(change)),
    emitChat: (event: unknown) => chat.forEach((h) => h(event)),
  };
}

describe("useInboxEntry", () => {
  it("reads the entry on open, through the All twin under All projects, and marks it read once", async () => {
    const r = rig();
    const { result, rerender } = renderHook((p: { all: boolean }) => useInboxEntryFrom(r.sources, { entryId: "req-1", allProjects: p.all }), {
      initialProps: { all: true },
    });
    await waitFor(() => expect(result.current.thread?.id).toBe("req-1"));
    expect(r.reads().map((c) => c.method)).toEqual(["operator.inboxThreadAll"]);
    expect(r.calls.filter((c) => c.method === "operator.markNoticesRead")).toEqual([
      { method: "operator.markNoticesRead", params: { requestIds: ["req-1"] } },
    ]);
    await act(async () => {
      await result.current.refresh();
    });
    expect(r.calls.filter((c) => c.method === "operator.markNoticesRead")).toHaveLength(1);
    rerender({ all: false });
    await waitFor(() => expect(r.reads().at(-1)?.method).toBe("operator.inboxThread"));
  });

  it("marks an edited entry read on open, from the server's own mark (`updated: true`)", async () => {
    const r = rig({ id: "req-2", status: "pending", unread: false, updated: true });
    const { result } = renderHook(() => useInboxEntryFrom(r.sources, { entryId: "req-2", allProjects: false }));
    await waitFor(() => expect(result.current.thread?.id).toBe("req-2"));
    expect(r.calls.filter((c) => c.method === "operator.markNoticesRead")).toEqual([
      { method: "operator.markNoticesRead", params: { requestIds: ["req-2"] } },
    ]);
  });

  it("reads again on a question change and on its reply run's end, not on others", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const r = rig({ id: "req-1", status: "pending" });
      const { result } = renderHook(() => useInboxEntryFrom(r.sources, { entryId: "req-1", allProjects: false }));
      await waitFor(() => expect(result.current.loading).toBe(false));
      const before = r.reads().length;

      act(() => r.emitArc({ reason: "job" }));
      act(() => r.emitChat({ runId: "run-x", state: "final" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(INBOX_REREAD_DELAY_MS + 10);
      });
      expect(r.reads().length).toBe(before);

      r.bump();
      act(() => r.emitArc({ reason: "question" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(INBOX_REREAD_DELAY_MS + 10);
      });
      await waitFor(() => expect(result.current.thread?.revision).toBe(2));

      act(() => result.current.noteReplyRun("run-1"));
      const afterReply = r.reads().length;
      act(() => r.emitChat({ runId: "run-1", state: "delta" }));
      act(() => r.emitChat({ runId: "run-1", state: "final" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(INBOX_REREAD_DELAY_MS + 10);
      });
      expect(r.reads().length).toBe(afterReply + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows a new entry as loading at once, never the last entry's thread", async () => {
    const r = rig({ id: "x", status: "pending" });
    const { result, rerender } = renderHook((p: { id: string }) => useInboxEntryFrom(r.sources, { entryId: p.id, allProjects: false }), {
      initialProps: { id: "req-1" },
    });
    await waitFor(() => expect(result.current.thread?.id).toBe("req-1"));
    rerender({ id: "req-2" });
    expect(result.current.thread).toBeNull();
    expect(result.current.loading).toBe(true);
    await waitFor(() => expect(result.current.thread?.id).toBe("req-2"));
  });
});
