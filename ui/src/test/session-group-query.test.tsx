/** @vitest-environment jsdom */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  listeners: new Set<(event: unknown) => void>(),
  request: vi.fn(),
}));

vi.mock("@/gateway/orchestrationEvents", () => ({
  getOrchestrationEventStream: () => ({
    subscribe: (listener: (event: unknown) => void) => {
      state.listeners.add(listener);
      return () => state.listeners.delete(listener);
    },
  }),
}));

import { GatewayContext } from "@/gateway/store";
import { useSessionGroup } from "@/monitors/hooks";

function Probe({ name, sessionKey }: { name: string; sessionKey: string }) {
  const group = useSessionGroup(sessionKey);
  const firstCount = group?.members[0]?.count;
  return (
    <output data-testid={name}>
      {group ? `${group.activeKey}:${firstCount ?? "none"}` : "loading"}
    </output>
  );
}

function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false },
    },
  });
}

function createGateway() {
  return {
    status: "connected",
    request: state.request,
  };
}

function groupResponse(activeKey: string) {
  return {
    ok: true,
    payload: {
      rootKey: "agent:main:root",
      activeKey,
      members: [
        {
          key: "agent:main:root",
          agentId: "main",
          childKeys: [],
          role: "root",
          depth: 0,
        },
      ],
    },
  };
}

function callsFor(method: string) {
  return state.request.mock.calls.filter(([calledMethod]) => calledMethod === method);
}

beforeEach(() => {
  vi.clearAllMocks();
  state.listeners.clear();
});

describe("useSessionGroup", () => {
  it("shares one group and counts request between simultaneous consumers", async () => {
    state.request.mockImplementation((method: string, params?: { key?: string }) => {
      if (method === "session_group.get") {
        return Promise.resolve(groupResponse(params?.key ?? ""));
      }
      if (method === "session_index.counts") {
        return Promise.resolve({
          ok: true,
          payload: { counts: { "agent:main:root": 3 } },
        });
      }
      throw new Error(`Unexpected request: ${method}`);
    });

    const gateway = createGateway();
    const queryClient = createQueryClient();
    render(
      <QueryClientProvider client={queryClient}>
        <GatewayContext.Provider value={gateway as never}>
          <Probe name="header" sessionKey="agent:main:chat-a" />
          <Probe name="rail" sessionKey="agent:main:chat-a" />
        </GatewayContext.Provider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("header")).toHaveTextContent("agent:main:chat-a:3");
      expect(screen.getByTestId("rail")).toHaveTextContent("agent:main:chat-a:3");
    });
    expect(callsFor("session_group.get")).toHaveLength(1);
    expect(callsFor("session_index.counts")).toHaveLength(1);

    act(() => {
      for (const listener of state.listeners) {
        listener({
          seq: 1,
          type: "session_index.updated",
          scopeKey: "project:test",
          entityType: "session",
          entityId: "agent:main:root",
          createdAt: "2026-07-29T00:00:00.000Z",
        });
      }
    });

    await waitFor(
      () => {
        expect(callsFor("session_group.get")).toHaveLength(2);
        expect(callsFor("session_index.counts")).toHaveLength(2);
      },
      { timeout: 1_000 },
    );
  });

  it("does not expose a late result from the previous chat", async () => {
    let resolveFirst!: (value: ReturnType<typeof groupResponse>) => void;
    const firstResponse = new Promise<ReturnType<typeof groupResponse>>((resolve) => {
      resolveFirst = resolve;
    });

    state.request.mockImplementation((method: string, params?: { key?: string }) => {
      if (method === "session_group.get") {
        return params?.key === "agent:main:chat-a"
          ? firstResponse
          : Promise.resolve(groupResponse(params?.key ?? ""));
      }
      if (method === "session_index.counts") {
        return Promise.resolve({
          ok: true,
          payload: { counts: { "agent:main:root": 3 } },
        });
      }
      throw new Error(`Unexpected request: ${method}`);
    });

    const gateway = createGateway();
    const queryClient = createQueryClient();
    const view = render(
      <QueryClientProvider client={queryClient}>
        <GatewayContext.Provider value={gateway as never}>
          <Probe name="active" sessionKey="agent:main:chat-a" />
        </GatewayContext.Provider>
      </QueryClientProvider>,
    );

    view.rerender(
      <QueryClientProvider client={queryClient}>
        <GatewayContext.Provider value={gateway as never}>
          <Probe name="active" sessionKey="agent:main:chat-b" />
        </GatewayContext.Provider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("active")).toHaveTextContent("agent:main:chat-b:3");
    });

    await act(async () => {
      resolveFirst(groupResponse("agent:main:chat-a"));
      await firstResponse;
    });

    expect(screen.getByTestId("active")).toHaveTextContent("agent:main:chat-b:3");
  });
});
