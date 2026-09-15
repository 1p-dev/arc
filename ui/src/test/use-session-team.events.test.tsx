/** @vitest-environment jsdom */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OrchestrationEvent } from "@/gateway/orchestrationEvents";
import { GatewayContext } from "@/gateway/store";
import { TEAM_REFRESH_WINDOW_MS, useSessionTeam, type SessionTeam, type SessionTeamRow } from "@/hooks/useSessionTeam";

// The stream the hook subscribes to, replaced by a bus the test pushes events
// into: what matters here is which events become a request, not how the tail
// polls. Everything else the module exports stays real.
const bus = vi.hoisted(() => {
  const handlers = new Set<(event: unknown) => void>();
  return {
    handlers,
    emit(event: unknown) {
      for (const handler of [...handlers]) handler(event);
    },
  };
});
vi.mock("@/gateway/orchestrationEvents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/orchestrationEvents")>()),
  getOrchestrationEventStream: () => ({
    subscribe(handler: (event: unknown) => void) {
      bus.handlers.add(handler);
      return () => bus.handlers.delete(handler);
    },
  }),
}));

/** The websocket's lifecycle events, the registry's starts and stops. */
const lifecycle = { handlers: new Set<(event: unknown) => void>(), emit(event: unknown) { for (const h of [...this.handlers]) h(event); } };

const LEAD = "agent:main:aa:lead";
const HELPER = "agent:general:subagent:helper-1";

function row(key: string, over: Partial<SessionTeamRow> = {}): SessionTeamRow {
  return {
    key,
    agentId: "main",
    childKeys: [],
    role: "child",
    depth: 1,
    rootKey: LEAD,
    lastActiveAt: "2026-09-15T22:00:00.000Z",
    messageCount: 2,
    ...over,
  };
}

const team: SessionTeam = {
  rootKey: LEAD,
  depthMax: 1,
  leads: [],
  current: row(LEAD, { role: "root", depth: 0, childKeys: [HELPER] }),
  helpers: { active: [row(HELPER, { agentId: "general", parentKey: LEAD })], moreCount: 0 },
  totalHelpers: 1,
};

let seq = 0;
function updated(entityId: string, payload?: Record<string, unknown>): OrchestrationEvent {
  seq += 1;
  return {
    seq,
    type: "session_index.updated",
    scopeKey: "session_index",
    entityType: "session_index",
    entityId,
    createdAt: new Date(seq).toISOString(),
    payload,
  };
}

/** Run the fake clock forward, flushing the fetches and notifications it releases. */
async function elapse(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

/** Open the lead chat and wait for its one team request. */
async function openLead() {
  const request = vi.fn(async () => ({ ok: true, payload: { team } }));
  const gw = {
    status: "connected",
    request,
    on(type: string, handler: (event: unknown) => void) {
      if (type !== "sessions.changed") return () => {};
      lifecycle.handlers.add(handler);
      return () => lifecycle.handlers.delete(handler);
    },
  } as unknown as React.ContextType<typeof GatewayContext>;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <GatewayContext.Provider value={gw}>{children}</GatewayContext.Provider>
    </QueryClientProvider>
  );
  const { result } = renderHook(() => useSessionTeam(LEAD), { wrapper });
  await elapse(0);
  expect(result.current.team).not.toBeNull();
  expect(request).toHaveBeenCalledTimes(1);
  return { request, result };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  bus.handlers.clear();
  lifecycle.handlers.clear();
  vi.useRealTimers();
});

describe("useSessionTeam turns session-index events into requests", () => {
  it("a burst of events about unrelated chats is no request at all", async () => {
    const { request } = await openLead();
    await act(async () => {
      for (let i = 0; i < 20; i += 1) {
        // Another lead's helpers, streaming: the shape a scheduled run or
        // somebody else's chat puts on the bus.
        bus.emit(
          updated(`agent:other:subagent:worker-${i}`, {
            action: "message",
            agentId: "other",
            leadKey: "agent:other:aa:someone-else",
            rootKey: "agent:other:aa:someone-else",
          }),
        );
      }
    });
    await elapse(TEAM_REFRESH_WINDOW_MS * 3);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("members streaming is no request: a message never moves a face", async () => {
    const { request } = await openLead();
    await act(async () => {
      for (let i = 0; i < 20; i += 1) {
        bus.emit(updated(i % 2 ? LEAD : HELPER, { action: "message", agentId: "main" }));
      }
    });
    await elapse(TEAM_REFRESH_WINDOW_MS * 3);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("a burst of structural events about members is one request at once and one when the window closes, and an unchanged answer is the same team object", async () => {
    const { request, result } = await openLead();
    const before = result.current.team;
    await act(async () => {
      for (let i = 0; i < 20; i += 1) {
        bus.emit(updated(HELPER, { action: i % 2 ? "session_end" : "session_start", agentId: "general" }));
      }
    });
    // Leading edge: the first event refetched at once; the other nineteen are
    // owed to the trailing edge.
    await elapse(0);
    expect(request).toHaveBeenCalledTimes(2);
    await elapse(TEAM_REFRESH_WINDOW_MS - 1);
    expect(request).toHaveBeenCalledTimes(2);
    await elapse(1);
    expect(request).toHaveBeenCalledTimes(3);
    await elapse(TEAM_REFRESH_WINDOW_MS * 3);
    expect(request).toHaveBeenCalledTimes(3);
    // react-query's structural sharing: the same answer is the same object, so
    // the strip's memos do not re-run for it.
    expect(result.current.team).toBe(before);
  });

  it("a helper's run starting or stopping is a request through the same throttle, and another chat's is not", async () => {
    const { request } = await openLead();
    await act(async () => {
      lifecycle.emit({ sessionKey: "agent:other:subagent:x", reason: "subagent-status", parentSessionKey: "agent:other:aa:y" });
    });
    await elapse(0);
    expect(request).toHaveBeenCalledTimes(1);
    await act(async () => {
      for (let i = 0; i < 10; i += 1) {
        lifecycle.emit({ sessionKey: HELPER, reason: "subagent-status", parentSessionKey: LEAD });
      }
    });
    await elapse(0);
    expect(request).toHaveBeenCalledTimes(2);
    await elapse(TEAM_REFRESH_WINDOW_MS);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("a helper the cached team has never seen is a request when its start names this chat as its lead", async () => {
    const { request } = await openLead();
    await act(async () => {
      bus.emit(
        updated("agent:general:subagent:brand-new", { action: "session_start", agentId: "general", leadKey: LEAD, rootKey: LEAD }),
      );
    });
    // At once: the first structural event is the leading edge.
    await elapse(0);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenLastCalledWith("session_team.get", { sessionKey: LEAD });
    await elapse(TEAM_REFRESH_WINDOW_MS * 2);
    expect(request).toHaveBeenCalledTimes(2);
  });
});
