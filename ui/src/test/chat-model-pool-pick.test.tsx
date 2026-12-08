/** @vitest-environment jsdom */

import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const gateway = {
    status: "connected",
    request: vi.fn(),
    on: (event: string, handler: (payload: unknown) => void) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(handler);
      return () => listeners.get(event)?.delete(handler);
    },
    onStatus: () => () => {},
  };
  return { gateway, toast: { success: vi.fn(), error: vi.fn() } };
});

vi.mock("sonner", () => ({ toast: state.toast }));
vi.mock("@/gateway/store", async () => {
  const { createContext } = await import("react");
  return { GatewayContext: createContext(state.gateway) };
});
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected" }),
}));
vi.mock("@/monitors/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/hooks")>()),
  useAgentList: () => [],
}));

import {
  ChatModelProvider,
  useChatModel,
  useChatModelChatStartedRef,
  useChatModelSessionKeyRef,
} from "@/contexts/ChatModelContext";

type Latest = {
  chat: ReturnType<typeof useChatModel>;
  started: { current: boolean };
  key: { current: string | null };
};
let latest: Latest;

function Probe() {
  latest = { chat: useChatModel(), started: useChatModelChatStartedRef(), key: useChatModelSessionKeyRef() };
  return null;
}

function mount() {
  return render(
    <ChatModelProvider agentId="main">
      <Probe />
    </ChatModelProvider>,
  );
}

const GENERIC_ROUTE = {
  route: { poolId: "default", primary: { provider: "anthropic", model: "claude" }, fallbacks: [], source: "default" },
  effort: [],
  activePool: { id: "default", name: "Default Pool", source: "default", exists: true, payerSummary: "Default Pool (instance default accounts)" },
  sessionPool: null,
  projectPoolPolicy: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  state.gateway.request.mockImplementation(async (method: string) =>
    method === "routing.test" ? { ok: true, payload: GENERIC_ROUTE } : { ok: true, payload: {} },
  );
});
afterEach(cleanup);

describe("ChatModelContext: the chat's account pool", () => {
  it("reads the pool facts of the chat's own route", async () => {
    mount();
    await waitFor(() => expect(latest.chat.poolContext.activePool?.id).toBe("default"));
    expect(latest.chat.poolContext.activePool?.source).toBe("default");
    expect(latest.chat.poolDraft).toBeNull();
  });

  it("keeps a pool picked on a chat that has not started for its first message, and shows it at once", async () => {
    mount();
    await waitFor(() => expect(latest.chat.poolContext.activePool).not.toBeNull());
    let took = false;
    await act(async () => {
      took = await latest.chat.selectPool("g1");
    });
    expect(took).toBe(true);
    // Nothing is written yet: a chat with no session has nothing to patch.
    expect(state.gateway.request.mock.calls.some(([method]) => method === "sessions.patch")).toBe(false);
    expect(latest.chat.poolDraft).toEqual({ poolId: "g1", coversChildren: true });
    // The model picker re-scopes to the pick before any answer from the runtime.
    expect(latest.chat.poolId).toBe("g1");
    let drained: Record<string, unknown> = {};
    act(() => {
      drained = latest.chat.consumePendingSessionSettings();
    });
    expect(drained).toEqual({ poolId: "g1", poolCoversChildren: true });
  });

  it("keeps whether helpers follow the pool, and drops the pick on Inherit", async () => {
    mount();
    await waitFor(() => expect(latest.chat.poolContext.activePool).not.toBeNull());
    await act(async () => {
      await latest.chat.selectPool("g1", { coversChildren: false });
    });
    expect(latest.chat.poolDraft).toEqual({ poolId: "g1", coversChildren: false });
    await act(async () => {
      await latest.chat.selectPool(null);
    });
    expect(latest.chat.poolDraft).toBeNull();
    let drained: Record<string, unknown> = { stale: true };
    act(() => {
      drained = latest.chat.consumePendingSessionSettings();
    });
    expect(drained).toEqual({});
  });

  it("writes the pick now with sessions.patch on a chat that has started", async () => {
    mount();
    await waitFor(() => expect(latest.chat.poolContext.activePool).not.toBeNull());
    latest.started.current = true;
    latest.key.current = "agent:main:aa:chat-1";
    let took = false;
    await act(async () => {
      took = await latest.chat.selectPool("g1");
    });
    expect(took).toBe(true);
    expect(state.gateway.request).toHaveBeenCalledWith("sessions.patch", { key: "agent:main:aa:chat-1", poolId: "g1" });
    expect(latest.chat.poolDraft).toBeNull();
  });

  it("says so, and takes no effect, when the runtime refuses the pick", async () => {
    mount();
    await waitFor(() => expect(latest.chat.poolContext.activePool).not.toBeNull());
    latest.started.current = true;
    latest.key.current = "agent:main:aa:chat-1";
    state.gateway.request.mockImplementation(async (method: string) =>
      method === "sessions.patch"
        ? { ok: false, error: { message: "invalid poolId" } }
        : { ok: true, payload: GENERIC_ROUTE },
    );
    let took = true;
    await act(async () => {
      took = await latest.chat.selectPool("nope");
    });
    expect(took).toBe(false);
    expect(state.toast.error).toHaveBeenCalledWith("invalid poolId");
  });
});
