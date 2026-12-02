import { afterEach, describe, expect, it, vi } from "vitest";
import type { OrchestrationEvent } from "@/gateway/orchestrationEvents";
import {
  createRecentChatsWatch,
  RECENT_CHATS_ELSEWHERE_TTL_MS,
  RECENT_CHATS_REFRESH_WINDOW_MS,
} from "@/pages/projects/dashboardRecentChats";

afterEach(() => {
  vi.useRealTimers();
});

function indexEvent(entityId: string, action: string, payload: Record<string, unknown> = {}): OrchestrationEvent {
  return {
    seq: 1,
    type: "session_index.updated",
    scopeKey: "global",
    entityType: "session",
    entityId,
    createdAt: "2026-12-01T00:00:00.000Z",
    payload: { action, ...payload },
  };
}

describe("the project dashboard's recent chats", () => {
  it("re-reads for a chat it shows, folded per window, and never for a passthrough chat", () => {
    vi.useFakeTimers();
    const refresh = vi.fn();
    const watch = createRecentChatsWatch(refresh, { passthroughAgentId: "passthrough" });
    watch.listed(["agent:main:a", "agent:main:b"]);

    // A burst delivered together is one read.
    for (let i = 0; i < 50; i += 1) watch.offer(indexEvent(i % 2 ? "agent:main:a" : "agent:main:b", "message"));
    watch.offer(indexEvent("agent:passthrough:x", "message"));
    vi.advanceTimersByTime(0);
    expect(refresh).toHaveBeenCalledTimes(1);
    // More during the window after it fold into one read at its end.
    for (let i = 0; i < 50; i += 1) watch.offer(indexEvent("agent:main:a", "message"));
    vi.advanceTimersByTime(RECENT_CHATS_REFRESH_WINDOW_MS);
    expect(refresh).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(RECENT_CHATS_REFRESH_WINDOW_MS * 5);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("reads once for an unknown chat, then ignores it while the read showed it is in another project", () => {
    vi.useFakeTimers();
    const refresh = vi.fn();
    const watch = createRecentChatsWatch(refresh);
    watch.listed(["agent:main:a"]);

    watch.offer(indexEvent("agent:ops:elsewhere", "message"));
    vi.advanceTimersByTime(0);
    expect(refresh).toHaveBeenCalledTimes(1);
    // The read came back without it.
    watch.listed(["agent:main:a"]);

    for (let i = 0; i < 200; i += 1) watch.offer(indexEvent("agent:ops:elsewhere", "message"));
    // A rename of a chat the list does not show changes nothing.
    watch.offer(indexEvent("agent:ops:other", "title", { title: "x" }));
    vi.advanceTimersByTime(RECENT_CHATS_REFRESH_WINDOW_MS * 3);
    expect(refresh).toHaveBeenCalledTimes(1);

    // After the memory lapses it is asked about again.
    vi.advanceTimersByTime(RECENT_CHATS_ELSEWHERE_TTL_MS);
    watch.offer(indexEvent("agent:ops:elsewhere", "message"));
    vi.advanceTimersByTime(0);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("re-reads for a structural change and forgets what it knew about other projects", () => {
    vi.useFakeTimers();
    const refresh = vi.fn();
    const watch = createRecentChatsWatch(refresh);
    watch.listed([]);
    watch.offer(indexEvent("agent:ops:moved", "message"));
    vi.advanceTimersByTime(0);
    watch.listed([]);
    expect(refresh).toHaveBeenCalledTimes(1);

    watch.offer(indexEvent("agent:ops:moved", "project", { projectId: "here" }));
    vi.advanceTimersByTime(RECENT_CHATS_REFRESH_WINDOW_MS);
    expect(refresh).toHaveBeenCalledTimes(2);
    watch.listed(["agent:ops:moved"]);

    watch.offer(indexEvent("agent:ops:moved", "message"));
    vi.advanceTimersByTime(RECENT_CHATS_REFRESH_WINDOW_MS);
    expect(refresh).toHaveBeenCalledTimes(3);

    // Read signals and other event types are not the dashboard's.
    watch.offer({ ...indexEvent("agent:ops:moved", "message"), type: "session_index.read" });
    vi.advanceTimersByTime(RECENT_CHATS_REFRESH_WINDOW_MS * 2);
    expect(refresh).toHaveBeenCalledTimes(3);
  });
});
