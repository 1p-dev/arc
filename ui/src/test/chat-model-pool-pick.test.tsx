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
  return {
    gateway,
    toast: { success: vi.fn(), error: vi.fn() },
    /** What ProjectContext says; null is no provider at all. */
    project: null as null | { enabled: boolean; allProjects: boolean; scopeProjectId: string | undefined },
  };
});

vi.mock("sonner", () => ({ toast: state.toast }));
vi.mock("@/contexts/ProjectContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/contexts/ProjectContext")>()),
  useProjectOptional: () => state.project,
}));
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
import { noteChatPoolMayHaveChanged, noteChatPoolWritten } from "@/gateway/chatPoolChanges";
import { markModelCatalogChanged } from "@/gateway/modelCatalogRevision";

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
  state.project = null;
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
    expect(latest.chat.poolDraft).toEqual({ poolId: "g1", coversChildren: true, sent: false });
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
    expect(latest.chat.poolDraft).toEqual({ poolId: "g1", coversChildren: false, sent: false });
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

  // A blank chat has its key from the start (AgentRuntimeProvider restores it on mount), so its route is asked and
  // answered for that key before any pick. These cases run in that order.
  const BLANK_KEY = "agent:main:aa:blank-1";
  /** The pool on the chat's row, as the runtime has it. */
  let stored: string | null = null;

  function routeFor(params?: Record<string, unknown>) {
    const context = (params?.context ?? {}) as { chatSessionKey?: string };
    return context.chatSessionKey && stored
      ? {
          ok: true,
          payload: {
            ...GENERIC_ROUTE,
            route: { ...GENERIC_ROUTE.route, poolId: stored },
            sessionPool: { poolId: stored, assignedBy: "operator", coversChildren: true },
          },
        }
      : { ok: true, payload: GENERIC_ROUTE };
  }

  async function mountBlankChat() {
    stored = null;
    state.gateway.request.mockImplementation(async (method: string, params?: Record<string, unknown>) =>
      method === "routing.test" ? routeFor(params) : { ok: true, payload: {} },
    );
    mount();
    act(() => {
      latest.chat.restoreChatChoice({ sessionKey: BLANK_KEY, pin: null, chosenBy: null });
    });
    // Its route has answered for its key, with no pool: that is the state a pick is made in.
    await waitFor(() =>
      expect(
        state.gateway.request.mock.calls.some(
          ([method, params]) =>
            method === "routing.test" && (params as { context: { chatSessionKey?: string } }).context.chatSessionKey === BLANK_KEY,
        ),
      ).toBe(true),
    );
    await act(async () => {
      await Promise.resolve();
    });
  }

  it("keeps a pool picked on a blank chat although its route has already answered for its key", async () => {
    await mountBlankChat();
    await act(async () => {
      await latest.chat.selectPool("g1");
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(latest.chat.poolDraft).toMatchObject({ poolId: "g1", sent: false });
    expect(latest.chat.poolId).toBe("g1");
  });

  const accept = () =>
    act(async () => {
      latest.chat.consumePendingSessionSettings({ poolId: "g1", poolCoversChildren: true }, BLANK_KEY);
    });

  it("goes by the chat's own pool once the server has accepted the first message, though no run has started", async () => {
    await mountBlankChat();
    await act(async () => void (await latest.chat.selectPool("g1")));
    stored = "g1";
    await accept();
    await waitFor(() => expect(latest.chat.poolDraft).toBeNull());
    expect(latest.chat.poolId).toBe("g1");

    // The message still waits, and another pool is set for the chat: that one pays for it.
    stored = "claude-code";
    await act(async () => noteChatPoolMayHaveChanged(BLANK_KEY));
    await waitFor(() => expect(latest.chat.poolId).toBe("claude-code"));
    expect(latest.chat.poolContext.sessionPool).toMatchObject({ poolId: "claude-code" });
  });

  it("keeps the picked pool until a route asked for after the first message was accepted answers", async () => {
    await mountBlankChat();
    await act(async () => void (await latest.chat.selectPool("g1")));
    const answers: Array<() => void> = [];
    state.gateway.request.mockImplementation((method: string, params?: Record<string, unknown>) => {
      const chatSessionKey = (params?.context as { chatSessionKey?: string } | undefined)?.chatSessionKey;
      if (method !== "routing.test" || !chatSessionKey) return Promise.resolve({ ok: true, payload: GENERIC_ROUTE });
      // What the row holds as the read is asked for, not as it is answered.
      const answer = routeFor(params);
      return new Promise((resolve) => answers.push(() => resolve(answer)));
    });
    // Asked before the message is accepted, so it knows nothing of the pool.
    await act(async () => markModelCatalogChanged());
    expect(answers).toHaveLength(1);

    stored = "g1";
    await accept();
    expect(answers.length).toBeGreaterThan(1);
    await act(async () => answers[0]());
    expect(latest.chat.poolDraft).toMatchObject({ poolId: "g1", sent: true });
    expect(latest.chat.poolId).toBe("g1");

    await act(async () => answers.slice(1).forEach((answer) => answer()));
    expect(latest.chat.poolDraft).toBeNull();
    expect(latest.chat.poolId).toBe("g1");
  });

  it("drops a draft the chat's own route does not carry once its first run has started, so a send that did not store it never reads as stored", async () => {
    await mountBlankChat();
    await act(async () => {
      await latest.chat.selectPool("g1");
    });
    act(() => {
      latest.chat.consumePendingSessionSettings();
    });
    // The first run starts, and the chat's route (asked again) says it has no pool of its own.
    act(() => {
      latest.chat.notifyRunState(true);
    });
    await waitFor(() => expect(latest.chat.poolDraft).toBeNull());
    expect(latest.chat.poolId).toBe("default");
    expect(latest.chat.poolContext.sessionPool).toBeNull();
    // A second pick of the same pool is then a real pick, written live.
    latest.started.current = true;
    latest.key.current = BLANK_KEY;
    await act(async () => {
      await latest.chat.selectPool("g1");
    });
    expect(state.gateway.request).toHaveBeenCalledWith("sessions.patch", { key: BLANK_KEY, poolId: "g1" });
  });

  it("drops it too when the chat's own route carries it, with the chat's own pool in its place", async () => {
    await mountBlankChat();
    await act(async () => {
      await latest.chat.selectPool("g1");
    });
    act(() => {
      latest.chat.consumePendingSessionSettings();
    });
    stored = "g1";
    act(() => {
      latest.chat.notifyRunState(true);
    });
    await waitFor(() => expect(latest.chat.poolDraft).toBeNull());
    expect(latest.chat.poolContext.sessionPool).toMatchObject({ poolId: "g1" });
    expect(latest.chat.poolId).toBe("g1");
  });

  it("clears a draft when a live pick is written, since the write is the truth", async () => {
    mount();
    await waitFor(() => expect(latest.chat.poolContext.activePool).not.toBeNull());
    await act(async () => {
      await latest.chat.selectPool("g1");
    });
    expect(latest.chat.poolDraft).not.toBeNull();
    latest.started.current = true;
    latest.key.current = "agent:main:aa:chat-1";
    await act(async () => {
      await latest.chat.selectPool("claude-code");
    });
    expect(latest.chat.poolDraft).toBeNull();
  });

  it("asks a blank chat about the project it will be filed under, by the rule that files it, key or no key", async () => {
    const asked = () =>
      state.gateway.request.mock.calls
        .filter(([method]) => method === "routing.test")
        .map(([, params]) => (params as { context: Record<string, unknown> }).context)
        .filter((context) => context.agentId === "main");
    // A concrete project, Projects on, not All projects: the chat is filed under it.
    state.project = { enabled: true, allProjects: false, scopeProjectId: "p-local-one" };
    const first = mount();
    await waitFor(() => expect(asked().some((context) => context.projectId === "p-local-one")).toBe(true));
    // A blank chat has its key from the start: the project rides with it, as the runtime reads a chat with no row
    // from the project named, and a chat with a row from its own.
    act(() => {
      latest.chat.restoreChatChoice({ sessionKey: "agent:main:aa:blank-1", pin: null, chosenBy: null });
    });
    await waitFor(() =>
      expect(
        asked().some((context) => context.chatSessionKey === "agent:main:aa:blank-1" && context.projectId === "p-local-one"),
      ).toBe(true),
    );
    first.unmount();
    // Anywhere else the chat has no project of its own, so the runtime is not told one.
    for (const project of [
      { enabled: true, allProjects: true, scopeProjectId: "p-local-one" },
      { enabled: false, allProjects: false, scopeProjectId: "p-local-one" },
      { enabled: true, allProjects: false, scopeProjectId: "00000000-0000-0000-0000-000000000000" },
      { enabled: true, allProjects: false, scopeProjectId: undefined },
    ]) {
      state.gateway.request.mockClear();
      state.project = project;
      const view = mount();
      await waitFor(() => expect(asked().length).toBeGreaterThan(0));
      expect(asked().every((context) => !("projectId" in context))).toBe(true);
      view.unmount();
    }
  });

  describe("a route from before the chat's pool changed", () => {
    const LIVE = "agent:main:aa:changed";
    const open = async () => {
      mount();
      act(() => {
        latest.chat.restoreChatChoice({ sessionKey: LIVE, pin: null, chosenBy: null });
      });
      await waitFor(() => expect(latest.chat.poolContext.activePool).not.toBeNull());
      await act(async () => {});
      expect(latest.chat.poolContextOutdated).toBe(false);
    };
    const failRoute = (fails: boolean) =>
      state.gateway.request.mockImplementation(async (method: string) =>
        method !== "routing.test"
          ? { ok: true, payload: {} }
          : fails
            ? { ok: false, error: { message: "busy" } }
            : { ok: true, payload: GENERIC_ROUTE },
      );

    it("says that the newest read failed, whether it was refused or never answered, until one answers", async () => {
      await open();
      expect(latest.chat.poolRouteFailed).toBe(false);
      failRoute(true);
      await act(async () => markModelCatalogChanged());
      expect(latest.chat.poolRouteFailed).toBe(true);
      failRoute(false);
      await act(async () => markModelCatalogChanged());
      await waitFor(() => expect(latest.chat.poolRouteFailed).toBe(false));

      // Only the chat's own read: the default's is shared by the whole tab.
      state.gateway.request.mockImplementation(async (method: string, params?: { context?: { agentId?: string } }) => {
        if (params?.context?.agentId) throw new Error(`Request ${method} timed out`);
        return { ok: true, payload: method === "routing.test" ? GENERIC_ROUTE : {} };
      });
      await act(async () => markModelCatalogChanged());
      await waitFor(() => expect(latest.chat.poolRouteFailed).toBe(true));
    });

    it("doesn't take one chat's failed read for the next chat's, nor for a new chat's other project", async () => {
      const project = (scopeProjectId: string) => ({ enabled: true, allProjects: false, scopeProjectId });
      const tree = (
        <ChatModelProvider agentId="main">
          <Probe />
        </ChatModelProvider>
      );
      state.project = project("p-one");
      failRoute(true);
      const view = render(tree);
      const openChat = (sessionKey: string) =>
        act(async () => latest.chat.restoreChatChoice({ sessionKey, pin: null, chosenBy: null }));
      await openChat(LIVE);
      await waitFor(() => expect(latest.chat.poolRouteFailed).toBe(true));

      // The next reads stay open: nothing is known about them yet.
      state.gateway.request.mockImplementation(() => new Promise(() => {}));
      await openChat("agent:main:aa:another");
      expect(latest.chat.poolRouteFailed).toBe(false);

      failRoute(true);
      await act(async () => markModelCatalogChanged());
      await waitFor(() => expect(latest.chat.poolRouteFailed).toBe(true));
      state.gateway.request.mockImplementation(() => new Promise(() => {}));
      state.project = project("p-two");
      await act(async () =>
        view.rerender(
          <ChatModelProvider agentId="main">
            <Probe />
          </ChatModelProvider>,
        ),
      );
      expect(latest.chat.poolRouteFailed).toBe(false);
    });

    it("is outdated after a write until a route asked for since then answers", async () => {
      await open();
      failRoute(true);
      await act(async () => {
        noteChatPoolWritten(LIVE);
        markModelCatalogChanged();
      });
      expect(latest.chat.poolContextOutdated).toBe(true);
      failRoute(false);
      await act(async () => markModelCatalogChanged());
      await waitFor(() => expect(latest.chat.poolContextOutdated).toBe(false));
    });

    it("is read again after a change elsewhere, and outdated only when that read fails", async () => {
      await open();
      failRoute(true);
      // A failed read with no change before it says nothing about the pool.
      await act(async () => markModelCatalogChanged());
      expect(latest.chat.poolContextOutdated).toBe(false);
      await act(async () => noteChatPoolMayHaveChanged(LIVE));
      expect(latest.chat.poolContextOutdated).toBe(true);
      failRoute(false);
      await act(async () => noteChatPoolMayHaveChanged(LIVE));
      await waitFor(() => expect(latest.chat.poolContextOutdated).toBe(false));
    });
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
