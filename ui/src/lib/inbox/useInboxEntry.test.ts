/**
 * @vitest-environment jsdom
 */
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { createInboxApi } from "@/gateway/inboxApi";
import { INBOX_REREAD_DELAY_MS } from "./useInboxList";
import { REPLY_SIGN_CEILING_MS, REPLY_WAIT_GRACE_MS } from "./reply-work";
import { useInboxEntryFrom, type InboxEntrySources } from "./useInboxEntry";

/** The reply target's session, as the gateway stamps it on the reply run's frames. */
const SESSION = "agent:main:aa:2fc3bbe1-d0af-4d1f-a577-9d9ebdaf2a96";

/** As `sessions.active` answers (runtime/src/gateway/server-methods/sessions.ts, listActiveSessionRuns): the runs going now. */
function activeRuns(runs: Array<{ sessionKey: string; runId: string }>) {
  return {
    ts: Date.now(),
    runs: runs.map((r, i) => ({
      sessionKey: r.sessionKey,
      sessionId: `sess-${i}`,
      runId: r.runId,
      agentId: "main",
      projectId: "default",
      startedAt: Date.now() - 30_000,
      origin: "chat",
    })),
    queue: { budget: 4, reservedInteractive: 1, executing: runs.length, backgroundHeld: 0, holds: [], waiting: [] },
    resources: null,
  };
}

function rig(request: Record<string, unknown> = { id: "req-1", status: "pending", unread: true }) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const arc = new Set<(change: unknown) => void>();
  const chat = new Set<(event: unknown) => void>();
  const agent = new Set<(event: unknown) => void>();
  let revision = 1;
  // What the server holds now: a test changes it between reads, as the server's own writes would.
  const server = {
    request: { ...request } as Record<string, unknown>,
    messages: [] as unknown[],
    active: activeRuns([]) as unknown,
    activeFails: false,
    markReadFails: false,
  };
  const api = createInboxApi(async (method, params) => {
    calls.push({ method, params });
    if (method === "operator.inboxThread" || method === "operator.inboxThreadAll") {
      const req = server.request;
      // As operator.inboxThread answers: the thread, with the entry's conversation state, and the decorated row.
      return {
        ok: true,
        payload: {
          id: params.id,
          revision,
          unread: req.unread === true,
          body: null,
          messages: server.messages,
          ...(req.conversationState ? { conversationState: req.conversationState } : {}),
          request: { ...req, id: params.id },
        },
      };
    }
    if (method === "sessions.active") {
      if (server.activeFails) return { ok: false, error: { code: "UNAVAILABLE", message: "gateway busy" } };
      return { ok: true, payload: server.active };
    }
    if (method === "operator.markNoticesRead" && server.markReadFails) {
      return { ok: false, error: { code: "UNAVAILABLE", message: "gateway busy" } };
    }
    return { ok: true, payload: {} };
  });
  const sources: InboxEntrySources = {
    api,
    onArcChanged: (h) => (arc.add(h), () => arc.delete(h)),
    onChat: (h) => (chat.add(h), () => chat.delete(h)),
    onAgent: (h) => (agent.add(h), () => agent.delete(h)),
  };
  return {
    sources,
    calls,
    server,
    reads: () => calls.filter((c) => c.method.startsWith("operator.inboxThread")),
    bump: () => (revision += 1),
    emitArc: (change: unknown) => arc.forEach((h) => h(change)),
    emitChat: (event: unknown) => chat.forEach((h) => h(event)),
    emitAgent: (event: unknown) => agent.forEach((h) => h(event)),
  };
}

/** The gateway's `agent` lifecycle frame for a run (server-chat.ts broadcasts it to every client). */
const lifecycle = (runId: string, phase: string) => ({ runId, seq: 1, stream: "lifecycle", ts: Date.now(), sessionKey: SESSION, data: { phase } });
/** The gateway's `chat` frame for a run's end. */
const chatEnd = (runId: string, state = "final", text?: string) => ({
  runId,
  sessionKey: SESSION,
  seq: 9,
  state,
  ...(text ? { message: { role: "assistant", content: [{ type: "text", text }], timestamp: Date.now() } } : {}),
});

/** The entry as the server holds it once the operator's reply is accepted (registry.ts replyToRequest). */
function answering(runId: string, at = new Date()) {
  return { conversationState: "answering", replyTurnRunId: runId, replyTurnAt: at.toISOString(), replyTo: SESSION };
}

describe("useInboxEntry: the working sign for a reply", () => {
  it("shows from the accept, says it waits while queued behind other work, runs at the run's start, and goes once the reply is read", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const r = rig({ id: "req-1", status: "pending" });
      const { result } = renderHook(() => useInboxEntryFrom(r.sources, { entryId: "req-1", allProjects: false }));
      await waitFor(() => expect(result.current.loading).toBe(false));
      expect(result.current.replyWork).toBeNull();

      // Accepted: the server has recorded the reply turn and queued it behind Mai's running turn, which
      // `sessions.active` shows on the reply's session.
      r.server.active = activeRuns([{ sessionKey: SESSION, runId: "run-busy" }]);
      Object.assign(r.server.request, answering("run-1"));
      act(() => result.current.noteReplyRun("run-1", SESSION));
      expect(result.current.replyWork).toBe("starting");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(REPLY_WAIT_GRACE_MS + 20);
      });
      expect(result.current.replyWork).toBe("waiting");
      // Another run of the same chat (the busy turn ahead) changes nothing.
      act(() => r.emitAgent(lifecycle("run-busy", "start")));
      act(() => r.emitChat(chatEnd("run-busy", "final", "Done with the other thing.")));
      expect(result.current.replyWork).toBe("waiting");

      act(() => r.emitAgent(lifecycle("run-1", "start")));
      expect(result.current.replyWork).toBe("running");

      // The run ends: the sign stays until the read that brings the reply, then goes with the reply in one paint.
      act(() => r.emitChat(chatEnd("run-1", "final", "Here's the full wording.")));
      expect(result.current.replyWork).toBe("running");
      Object.assign(r.server.request, { conversationState: "replied", agentRepliedAt: new Date().toISOString() });
      r.server.messages = [{ id: "a-1", role: "agent", at: new Date().toISOString(), runId: "run-1", parts: [{ type: "text", text: "Here's the full wording." }] }];
      await act(async () => {
        await vi.advanceTimersByTimeAsync(INBOX_REREAD_DELAY_MS + 10);
      });
      await waitFor(() => expect(result.current.thread?.messages).toHaveLength(1));
      expect(result.current.replyWork).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows waiting for the whole time a second reply queues behind this entry's still-running first reply", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const r = rig({ id: "req-1", status: "pending" });
      const { result } = renderHook(() => useInboxEntryFrom(r.sources, { entryId: "req-1", allProjects: false }));
      await waitFor(() => expect(result.current.loading).toBe(false));

      // First reply starts running on the entry's session.
      r.server.active = activeRuns([{ sessionKey: SESSION, runId: "run-first" }]);
      Object.assign(r.server.request, answering("run-first"));
      act(() => result.current.noteReplyRun("run-first", SESSION));
      act(() => r.emitAgent(lifecycle("run-first", "start")));
      expect(result.current.replyWork).toBe("running");

      // Second reply is sent while the first turn is still running: it queues behind run-first.
      Object.assign(r.server.request, answering("run-second"));
      act(() => result.current.noteReplyRun("run-second", SESSION));
      await waitFor(() => expect(r.calls.filter((c) => c.method === "sessions.active")).toHaveLength(2));
      expect(result.current.replyWork).toBe("running");

      // Once past the wait grace, the entry must show "waiting" for the entire time run-first keeps running.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(REPLY_WAIT_GRACE_MS + 20);
      });
      expect(result.current.replyWork).toBe("waiting");

      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(result.current.replyWork).toBe("waiting");

      // First turn finishes and its answer is read; the second turn has not started yet, so it stays waiting.
      act(() => r.emitChat(chatEnd("run-first", "final", "First answer.")));
      expect(result.current.replyWork).toBe("waiting");
      r.server.messages = [{ id: "a-1", role: "agent", at: new Date().toISOString(), runId: "run-first", parts: [{ type: "text", text: "First answer." }] }];
      await act(async () => {
        await vi.advanceTimersByTimeAsync(INBOX_REREAD_DELAY_MS + 10);
      });
      expect(result.current.replyWork).toBe("waiting");

      // Second turn starts, then finishes and is read.
      act(() => r.emitAgent(lifecycle("run-second", "start")));
      expect(result.current.replyWork).toBe("running");
      act(() => r.emitChat(chatEnd("run-second", "final", "Second answer.")));
      Object.assign(r.server.request, { conversationState: "replied", agentRepliedAt: new Date().toISOString() });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(INBOX_REREAD_DELAY_MS + 10);
      });
      await waitFor(() => expect(result.current.replyWork).toBeNull());
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the plain sign for an idle agent whose run is slow to start (Roll 159: the start came at 2.4 s)", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const r = rig({ id: "req-1", status: "pending" });
      const { result } = renderHook(() => useInboxEntryFrom(r.sources, { entryId: "req-1", allProjects: false }));
      await waitFor(() => expect(result.current.loading).toBe(false));
      // Nothing runs on the reply's session; another chat's run is no reason to wait.
      r.server.active = activeRuns([{ sessionKey: "agent:lumi:aa:0b9d4c1e", runId: "run-elsewhere" }]);
      Object.assign(r.server.request, answering("run-idle"));
      act(() => result.current.noteReplyRun("run-idle", SESSION));
      await waitFor(() => expect(r.calls.some((c) => c.method === "sessions.active")).toBe(true));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_400);
      });
      expect(result.current.replyWork).toBe("starting");
      act(() => r.emitAgent(lifecycle("run-idle", "start")));
      expect(result.current.replyWork).toBe("running");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the plain sign, never the waiting words, when the runs can't be read", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const r = rig({ id: "req-1", status: "pending" });
      const { result } = renderHook(() => useInboxEntryFrom(r.sources, { entryId: "req-1", allProjects: false }));
      await waitFor(() => expect(result.current.loading).toBe(false));
      r.server.activeFails = true;
      Object.assign(r.server.request, answering("run-unread"));
      act(() => result.current.noteReplyRun("run-unread", SESSION));
      await waitFor(() => expect(r.calls.some((c) => c.method === "sessions.active")).toBe(true));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(REPLY_WAIT_GRACE_MS * 5);
      });
      expect(result.current.replyWork).toBe("starting");
    } finally {
      vi.useRealTimers();
    }
  });

  it("goes on the run's end even when the read does not bring the reply (a reply the thread fails to show)", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const r = rig({ id: "req-1", status: "pending" });
      const { result } = renderHook(() => useInboxEntryFrom(r.sources, { entryId: "req-1", allProjects: false }));
      await waitFor(() => expect(result.current.loading).toBe(false));
      Object.assign(r.server.request, answering("run-2"));
      act(() => result.current.noteReplyRun("run-2"));
      act(() => r.emitAgent(lifecycle("run-2", "start")));
      expect(result.current.replyWork).toBe("running");
      // 17 Dec 16:21: the answer was written and the run ended, but the thread read had no agent row for it. The
      // server still stamped the reply (replied); here it also says "answering", as after a silent final, which must
      // not bring the ended run back.
      act(() => r.emitChat(chatEnd("run-2", "final", "You're right that Gemini CLI is gone.")));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(INBOX_REREAD_DELAY_MS + 10);
      });
      await waitFor(() => expect(result.current.replyWork).toBeNull());
      expect(result.current.thread?.messages).toEqual([]);
      await act(async () => {
        await result.current.refresh();
      });
      expect(result.current.replyWork).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("goes when the run is stopped or fails", async () => {
    for (const state of ["aborted", "error"]) {
      const r = rig({ id: "req-1", status: "pending" });
      const { result, unmount } = renderHook(() => useInboxEntryFrom(r.sources, { entryId: "req-1", allProjects: false }));
      await waitFor(() => expect(result.current.loading).toBe(false));
      Object.assign(r.server.request, answering("run-3"));
      act(() => result.current.noteReplyRun("run-3"));
      act(() => r.emitAgent(lifecycle("run-3", "start")));
      Object.assign(r.server.request, { conversationState: "replied" });
      act(() => r.emitChat(chatEnd("run-3", state)));
      await waitFor(() => expect(result.current.replyWork).toBeNull());
      unmount();
    }
  });

  it("opened again while a reply is being answered (a reload, another device), shows the sign from the server's run and ends on it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const r = rig({ id: "req-1", status: "pending", ...answering("run-4", new Date(Date.now() - 20_000)) });
      const { result } = renderHook(() => useInboxEntryFrom(r.sources, { entryId: "req-1", allProjects: false }));
      await waitFor(() => expect(result.current.replyWork).toBe("running"));
      Object.assign(r.server.request, { conversationState: "replied" });
      act(() => r.emitChat(chatEnd("run-4", "final", "Done.")));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(INBOX_REREAD_DELAY_MS + 10);
      });
      await waitFor(() => expect(result.current.replyWork).toBeNull());
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows nothing for a run that ended before its accept came back", async () => {
    const r = rig({ id: "req-1", status: "pending" });
    const { result } = renderHook(() => useInboxEntryFrom(r.sources, { entryId: "req-1", allProjects: false }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    Object.assign(r.server.request, answering("run-5"));
    act(() => r.emitChat(chatEnd("run-5", "final", "Quick answer.")));
    act(() => result.current.noteReplyRun("run-5"));
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.replyWork).toBeNull();
  });

  it("stops by itself at the server's no-reply-yet point when the run's end never comes (a restart cut it)", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const r = rig({ id: "req-1", status: "pending" });
      const { result } = renderHook(() => useInboxEntryFrom(r.sources, { entryId: "req-1", allProjects: false }));
      await waitFor(() => expect(result.current.loading).toBe(false));
      Object.assign(r.server.request, answering("run-6"));
      act(() => result.current.noteReplyRun("run-6"));
      act(() => r.emitAgent(lifecycle("run-6", "start")));
      expect(result.current.replyWork).toBe("running");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(REPLY_SIGN_CEILING_MS - 5_000);
      });
      expect(result.current.replyWork).toBe("running");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_100);
      });
      expect(result.current.replyWork).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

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

  it("says when the server has marked the entry read, so the list and its badge read again", async () => {
    const r = rig();
    const onRead = vi.fn(() => r.calls.filter((c) => c.method === "operator.markNoticesRead").length);
    const { result } = renderHook(() => useInboxEntryFrom(r.sources, { entryId: "req-1", allProjects: false, onRead }));
    await waitFor(() => expect(onRead).toHaveBeenCalledTimes(1));
    // Only after the server was asked: a list read before that would still say unread.
    expect(onRead).toHaveReturnedWith(1);
    await act(async () => {
      await result.current.refresh();
    });
    expect(onRead).toHaveBeenCalledTimes(1);
  });

  it("leaves an entry unread that he marked so after opening it read, and still reads an edit", async () => {
    const r = rig({ id: "req-1", status: "pending", unread: false });
    const onRead = vi.fn();
    const { result } = renderHook(() => useInboxEntryFrom(r.sources, { entryId: "req-1", allProjects: false, onRead }));
    const marks = () => r.calls.filter((c) => c.method === "operator.markNoticesRead").length;
    await waitFor(() => expect(result.current.thread?.id).toBe("req-1"));

    r.server.request.unread = true;
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.thread?.unread).toBe(true);
    expect(marks()).toBe(0);
    expect(onRead).not.toHaveBeenCalled();

    r.server.request.updated = true;
    await act(async () => {
      await result.current.refresh();
    });
    expect(marks()).toBe(1);
  });

  it("marks the entry read again for a reply that arrives while it is open, and leaves Mark unread alone", async () => {
    const r = rig({ id: "req-1", status: "pending", unread: true });
    const onRead = vi.fn();
    const { result } = renderHook(() => useInboxEntryFrom(r.sources, { entryId: "req-1", allProjects: false, onRead }));
    const marks = () => r.calls.filter((c) => c.method === "operator.markNoticesRead").length;
    await waitFor(() => expect(onRead).toHaveBeenCalledTimes(1));

    // The server makes the entry unread again with the reply's own time (runtime conversation-state.ts).
    Object.assign(r.server.request, { unread: true, conversationState: "replied", agentRepliedAt: "2026-12-24T14:00:00.000Z" });
    await act(async () => {
      await result.current.refresh();
    });
    expect(marks()).toBe(2);
    await waitFor(() => expect(onRead).toHaveBeenCalledTimes(2));

    // Still unread with no newer reply: he pressed Mark unread, and a re-read must not undo it.
    await act(async () => {
      await result.current.refresh();
    });
    expect(marks()).toBe(2);
    // Nor does writing again, which clears the last reply's time until the next one.
    Object.assign(r.server.request, { conversationState: "answering", agentRepliedAt: undefined });
    await act(async () => {
      await result.current.refresh();
    });
    expect(marks()).toBe(2);

    Object.assign(r.server.request, { conversationState: "replied", agentRepliedAt: "2026-12-24T14:05:00.000Z" });
    await act(async () => {
      await result.current.refresh();
    });
    expect(marks()).toBe(3);
  });

  it("reads a reply that arrives in an entry he opened already read", async () => {
    const r = rig({ id: "req-1", status: "pending", unread: false });
    const { result } = renderHook(() => useInboxEntryFrom(r.sources, { entryId: "req-1", allProjects: false }));
    const marks = () => r.calls.filter((c) => c.method === "operator.markNoticesRead").length;
    await waitFor(() => expect(result.current.thread?.id).toBe("req-1"));
    expect(marks()).toBe(0);

    Object.assign(r.server.request, { unread: true, conversationState: "replied", agentRepliedAt: "2026-12-24T14:00:00.000Z" });
    await act(async () => {
      await result.current.refresh();
    });
    expect(marks()).toBe(1);
  });

  it("keeps an entry he marks unread while it is open, through a reply and an edit, until he writes or opens it again", async () => {
    const r = rig({ id: "req-1", status: "pending", unread: false });
    const { result, unmount } = renderHook(() => useInboxEntryFrom(r.sources, { entryId: "req-1", allProjects: false }));
    const marks = () => r.calls.filter((c) => c.method === "operator.markNoticesRead").length;
    const reread = () => act(async () => await result.current.refresh());
    await waitFor(() => expect(result.current.thread?.id).toBe("req-1"));

    act(() => result.current.keepUnread(true));
    Object.assign(r.server.request, { unread: true, updated: true, agentRepliedAt: "2026-12-24T14:00:00.000Z" });
    await reread();
    expect(marks()).toBe(0);

    // He writes in it: the answer to that is read as it arrives.
    Object.assign(r.server.request, { updated: false });
    await act(async () => result.current.noteReplyRun("run-1"));
    expect(marks()).toBe(0);
    Object.assign(r.server.request, { agentRepliedAt: "2026-12-24T14:05:00.000Z" });
    await reread();
    expect(marks()).toBe(1);

    // Marked unread once more and closed: opening it again reads it.
    act(() => result.current.keepUnread(true));
    unmount();
    renderHook(() => useInboxEntryFrom(r.sources, { entryId: "req-1", allProjects: false }));
    await waitFor(() => expect(marks()).toBe(2));
  });

  it("marks an information entry read and tells the list, so its row loses the unread dot immediately", async () => {
    // As the server stores one: settled from the start, in the list only while it is unread.
    const r = rig({ id: "req-1", status: "cancelled", cancelReason: "info_only", expectReply: false, unread: true });
    const onRead = vi.fn();
    const { result } = renderHook(() => useInboxEntryFrom(r.sources, { entryId: "req-1", allProjects: false, onRead }));
    await waitFor(() => expect(result.current.thread?.id).toBe("req-1"));
    await waitFor(() => expect(onRead).toHaveBeenCalledTimes(1));
    expect(r.calls.filter((c) => c.method === "operator.markNoticesRead")).toHaveLength(1);
  });

  it("marks a legacy pending notice read once on open even when server unread is false", async () => {
    const r = rig({
      id: "req-legacy",
      status: "pending",
      expectReply: false,
      unread: false,
      action: { kind: "open_chat", prompt: "Show me" },
    });
    const onRead = vi.fn();
    const { result } = renderHook(() => useInboxEntryFrom(r.sources, { entryId: "req-legacy", allProjects: false, onRead }));
    await waitFor(() => expect(onRead).toHaveBeenCalledTimes(1));
    expect(r.calls.filter((c) => c.method === "operator.markNoticesRead")).toEqual([
      { method: "operator.markNoticesRead", params: { requestIds: ["req-legacy"] } },
    ]);
  });

  it("says nothing for an entry that was read already, or that the server could not mark", async () => {
    const onRead = vi.fn();
    const read = rig({ id: "req-1", status: "pending", unread: false });
    const first = renderHook(() => useInboxEntryFrom(read.sources, { entryId: "req-1", allProjects: false, onRead }));
    await waitFor(() => expect(first.result.current.thread?.id).toBe("req-1"));

    const failing = rig();
    failing.server.markReadFails = true;
    const second = renderHook(() => useInboxEntryFrom(failing.sources, { entryId: "req-1", allProjects: false, onRead }));
    await waitFor(() => expect(second.result.current.thread?.id).toBe("req-1"));
    await act(async () => undefined);
    expect(failing.calls.filter((c) => c.method === "operator.markNoticesRead")).toHaveLength(1);
    expect(onRead).not.toHaveBeenCalled();
  });

  it("marks an edited entry read on open, from the server's own mark (`updated: true`)", async () => {
    const r = rig({ id: "req-2", status: "pending", unread: false, updated: true });
    const { result } = renderHook(() => useInboxEntryFrom(r.sources, { entryId: "req-2", allProjects: false }));
    await waitFor(() => expect(result.current.thread?.id).toBe("req-2"));
    expect(r.calls.filter((c) => c.method === "operator.markNoticesRead")).toEqual([
      { method: "operator.markNoticesRead", params: { requestIds: ["req-2"] } },
    ]);
  });

  it("marks a waiting Vault request read when opened directly even though server unread is false, unless markRead fails or Mark unread is held", async () => {
    const vaultReq = {
      id: "vault-req-1",
      status: "pending",
      expectReply: false,
      unread: false,
      vaultRequest: { kind: "access", id: "vreq-1" },
    };
    const onRead = vi.fn();
    const ok = rig(vaultReq);
    const { result } = renderHook(() => useInboxEntryFrom(ok.sources, { entryId: "vault-req-1", allProjects: false, onRead }));
    await waitFor(() => expect(onRead).toHaveBeenCalledTimes(1));
    expect(ok.calls.filter((c) => c.method === "operator.markNoticesRead")).toEqual([
      { method: "operator.markNoticesRead", params: { requestIds: ["vault-req-1"] } },
    ]);

    // Mark unread while open: a subsequent re-read must not mark it read again.
    act(() => result.current.keepUnread(true));
    ok.server.request.unread = true;
    await act(async () => {
      await result.current.refresh();
    });
    expect(ok.calls.filter((c) => c.method === "operator.markNoticesRead")).toHaveLength(1);

    // Failed markRead must not call onRead.
    const onFailRead = vi.fn();
    const failing = rig(vaultReq);
    failing.server.markReadFails = true;
    const second = renderHook(() => useInboxEntryFrom(failing.sources, { entryId: "vault-req-1", allProjects: false, onRead: onFailRead }));
    await waitFor(() => expect(second.result.current.thread?.id).toBe("vault-req-1"));
    await act(async () => undefined);
    expect(failing.calls.filter((c) => c.method === "operator.markNoticesRead")).toHaveLength(1);
    expect(onFailRead).not.toHaveBeenCalled();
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

  it("keeps reading again on its reply run's end when the read gives no conversation state (the old shape)", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const r = rig({ id: "req-1", status: "pending" });
      const { result } = renderHook(() => useInboxEntryFrom(r.sources, { entryId: "req-1", allProjects: false }));
      await waitFor(() => expect(result.current.loading).toBe(false));
      act(() => result.current.noteReplyRun("run-1"));
      await waitFor(() => expect(result.current.replyWork).toBe("starting"));
      const afterReply = r.reads().length;
      act(() => r.emitChat({ runId: "run-1", sessionKey: SESSION, seq: 4, state: "final" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(INBOX_REREAD_DELAY_MS + 10);
      });
      await waitFor(() => expect(r.reads().length).toBe(afterReply + 1));
      await waitFor(() => expect(result.current.replyWork).toBeNull());
    } finally {
      vi.useRealTimers();
    }
  });

  it("re-reads when the asking chat finishes a turn while Explain more is pending, even without arc.changed", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const r = rig({
        id: "req-1",
        status: "pending",
        explainRequestedAt: "2026-12-21T11:40:29.000Z",
        source: { kind: "agent", agentId: "main", sessionKey: SESSION },
      });
      const { result } = renderHook(() => useInboxEntryFrom(r.sources, { entryId: "req-1", allProjects: false }));
      await waitFor(() => expect(result.current.loading).toBe(false));
      const before = r.reads().length;

      // Another chat ending does not trigger a re-read.
      act(() => r.emitChat({ runId: "other-run", sessionKey: "agent:other:main", seq: 1, state: "final" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(INBOX_REREAD_DELAY_MS + 10);
      });
      expect(r.reads().length).toBe(before);

      // The asking chat finishes its Explain more turn and updated the entry to revision 2 (without arc.changed).
      r.bump();
      delete r.server.request.explainRequestedAt;
      r.server.request.body = { markdown: "## What happened\nDetailed explanation." };
      act(() => r.emitChat(chatEnd("explain-run", "final", "I've added the full picture.")));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(INBOX_REREAD_DELAY_MS + 10);
      });
      await waitFor(() => expect(result.current.thread?.revision).toBe(2));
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
