/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "@/gateway/client";
import type { OrchestrationEvent } from "@/gateway/orchestrationEvents";
import { GatewayContext } from "@/gateway/store";
import { UNREAD_CHATS_WINDOW_MS, useUnreadChats } from "@/hooks/useUnreadChats";
import { mayChangeUnread, readUnreadSummary, UNREAD_SUMMARY_METHOD } from "@/lib/unread-chats";

const events = vi.hoisted(() => ({ handlers: new Set<(event: unknown) => void>(), handler: (event: unknown) => { for (const hear of [...events.handlers]) hear(event); } }));
vi.mock("@/gateway/useOrchestrationEvents", async () => {
  const { useEffect } = await import("react");
  return {
    useOrchestrationEvents: (handler: (event: unknown) => void) => useEffect(() => {
      events.handlers.add(handler);
      return () => { events.handlers.delete(handler); };
    }, [handler]),
  };
});

const event = (type: string, action?: string, entityId = "agent:marlow:aa:fair-1") => ({ type, entityId, payload: { action } }) as unknown as OrchestrationEvent;

function mount(methods = [UNREAD_SUMMARY_METHOD]) {
  const request = vi.fn(async (_method: string, _params: { agentId?: string }): Promise<unknown> => ({ ok: true, payload: { all: 3, byProject: { harbour: 2 } } }));
  let say: (status: string) => void = () => {};
  const gateway = {
    status: "connected",
    error: null,
    features: { methods, events: [] },
    onStatus: (listener: (status: string) => void) => {
      const before = say;
      say = (status) => {
        before(status);
        listener(status);
      };
      return () => {};
    },
    on: () => () => {},
    request,
  };
  const wrapper = ({ children }: { children: ReactNode }) => (
    <GatewayContext.Provider value={gateway as unknown as GatewayClient}>{children}</GatewayContext.Provider>
  );
  const view = renderHook(() => useUnreadChats(), { wrapper });
  /** Another part of the page that shows a count, over the same connection. */
  const also = (agentId: string | null = null) => renderHook((of: string | null) => useUnreadChats(of), { wrapper, initialProps: agentId });
  return { request, also, unread: () => view.result.current, status: (next: string) => act(async () => say(next)) };
}
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("the unread counts, the rail's and the chat list's", () => {
  it("are read once on connecting, and gathered into one read however many messages come", async () => {
    const shown = mount();
    await pass(0);
    expect(shown.unread()).toEqual({ all: 3, byProject: { harbour: 2 } });
    for (let n = 0; n < 40; n += 1) act(() => events.handler(event("session_index.updated", "message")));
    await pass(UNREAD_CHATS_WINDOW_MS - 1);
    expect(shown.request).toHaveBeenCalledTimes(1);
    await pass(1);
    expect(shown.request).toHaveBeenCalledTimes(2);
    await pass(UNREAD_CHATS_WINDOW_MS * 3);
    expect(shown.request).toHaveBeenCalledTimes(2);
  });

  it("go away when a read fails or the connection is lost, so an old number never stands", async () => {
    const shown = mount();
    await pass(0);
    shown.request.mockResolvedValueOnce({ ok: false });
    act(() => events.handler(event("session_index.read")));
    await pass(UNREAD_CHATS_WINDOW_MS);
    expect(shown.unread()).toBeNull();
    act(() => events.handler(event("session_index.read")));
    await pass(UNREAD_CHATS_WINDOW_MS);
    expect(shown.unread()).not.toBeNull();
    await shown.status("disconnected");
    expect(shown.unread()).toBeNull();
  });

  it("are one read for everybody who shows them, also for a message they all hear", async () => {
    const shown = mount();
    const list = shown.also();
    await pass(0);
    expect(list.result.current).toEqual({ all: 3, byProject: { harbour: 2 } });
    act(() => events.handler(event("session_index.updated", "message")));
    await pass(UNREAD_CHATS_WINDOW_MS);
    expect(shown.request).toHaveBeenCalledTimes(2);
    // One that goes leaves the other its number.
    list.unmount();
    expect(shown.unread()).not.toBeNull();
  });

  it("are asked for one agent alone when one is picked, and never shown for another", async () => {
    const shown = mount();
    shown.request.mockImplementation(async (_method, params) => ({ ok: true, payload: { all: params.agentId ? 1 : 3, byProject: {} } }));
    const list = shown.also("wren");
    await pass(0);
    expect(shown.request.mock.calls.map(([, params]) => params)).toEqual([{}, { agentId: "wren" }]);
    expect([shown.unread()?.all, list.result.current?.all]).toEqual([3, 1]);
    list.rerender("marlow");
    expect(list.result.current).toBeNull();
    await pass(0);
    expect(shown.request.mock.calls.at(-1)?.[1]).toEqual({ agentId: "marlow" });
  });

  it("are not asked of a runtime that does not have them", async () => {
    const shown = mount([]);
    await pass(UNREAD_CHATS_WINDOW_MS);
    expect(shown.request).not.toHaveBeenCalled();
    expect(shown.unread()).toBeNull();
  });
});

describe("what can change a count", () => {
  it.each([
    ["session_index.updated", "message", true],
    ["session_index.updated", "trash", true],
    ["session_index.updated", "something-new", true],
    ["session_index.read", undefined, true],
    ["session_index.read_scope", undefined, true],
    ["session_index.updated", "title", false],
    ["session_index.updated", "pin", false],
    ["job.updated", undefined, false],
  ])("%s %s: %s", (type, action, expected) => {
    expect(mayChangeUnread(event(type, action))).toBe(expected);
  });

  it("takes no answer that is not one, and drops a project whose number is none", () => {
    expect(readUnreadSummary({ all: "3", byProject: {} })).toBeNull();
    expect(readUnreadSummary({ all: 3 })).toBeNull();
    expect(readUnreadSummary({ all: 3, byProject: { harbour: 2, orchard: "x" } })).toEqual({ all: 3, byProject: { harbour: 2 } });
  });
});
