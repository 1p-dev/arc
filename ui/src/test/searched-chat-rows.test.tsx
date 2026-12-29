/** @vitest-environment jsdom */

/** The rows the list has not loaded, over a mount that outlives the chats it shows, as the open helper's parent has. */
import { createElement, type ReactNode } from "react";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const events = vi.hoisted(() => ({ handler: null as ((event: unknown) => void) | null }));
vi.mock("@/gateway/useOrchestrationEvents", () => ({
  useOrchestrationEvents: (handler: (event: unknown) => void) => { events.handler = handler; },
}));

import { useSearchedChatRows } from "@/components/sidebar/chat-search/useSearchedChatRows";
import { GatewayContext } from "@/gateway/store";

const PARENT = "agent:main:parent";
const AT = "2026-12-01T09:00:00.000Z";
let reply: string;
let gate: Promise<void> | null;
const request = vi.fn(async (_method: string, { sessionKey }: { sessionKey: string }) => {
  const session = { sessionKey, agentId: "main", projectId: "p", title: "Parent", isPinned: false, pinLabel: null, updatedAt: AT, lastTextAt: AT, lastReply: reply };
  await gate;
  return { ok: true, payload: { session } };
});
const gateway = { status: "connected", error: null, request, onStatus: () => () => undefined };

beforeEach(() => {
  reply = "old";
  gate = null;
  request.mockClear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function show(keys: string[]) {
  const view = renderHook(({ shown }: { shown: string[] }) => useSearchedChatRows(shown, true, false), {
    initialProps: { shown: keys },
    wrapper: ({ children }: { children: ReactNode }) => createElement(GatewayContext.Provider, { value: gateway as never }, children),
  });
  return { show: (shown: string[]) => view.rerender({ shown }), reply: () => view.result.current.get(PARENT)?.lastReply };
}

it("asks for a chat again when it is shown again, since nothing told of it meanwhile", async () => {
  const rows = show([PARENT]);
  await waitFor(() => expect(rows.reply()).toBe("old"));
  rows.show([]);
  reply = "new";
  rows.show([PARENT]);
  await waitFor(() => expect(rows.reply()).toBe("new"));
  expect(request).toHaveBeenCalledTimes(2);
});

it("takes no late answer to the question of the time before", async () => {
  let release!: () => void;
  gate = new Promise((done) => { release = done; });
  const rows = show([PARENT]);
  rows.show([]);
  gate = null;
  reply = "new";
  rows.show([PARENT]);
  await waitFor(() => expect(rows.reply()).toBe("new"));
  await act(async () => { release(); });
  expect(rows.reply()).toBe("new");
});

it("doesn't read a chat that went away before its change was read", async () => {
  vi.useFakeTimers();
  const rows = show([PARENT]);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  act(() => events.handler?.({ type: "session_index.updated", entityId: PARENT, payload: { action: "message" } }));
  rows.show([]);
  await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
  expect(request).toHaveBeenCalledTimes(1);
  reply = "new";
  rows.show([PARENT]);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(rows.reply()).toBe("new");
});
