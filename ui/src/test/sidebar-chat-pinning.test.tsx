/** @vitest-environment jsdom */

import { readFileSync } from "node:fs";
import { createElement, createRef, type ReactNode, type RefObject } from "react";
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { GatewayContext } from "@/gateway/store";
import { useChatPinning } from "@/components/sidebar/recent-chats/useChatPinning";
import type { TaggedSessionRow } from "@/monitors/hooks";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const request = vi.fn();
const gateway = { status: "connected", request, on: vi.fn(() => () => undefined) };

function wrapper({ children }: { children: ReactNode }) {
  return createElement(GatewayContext.Provider, { value: gateway as never }, children);
}

function chat(key: string): TaggedSessionRow {
  return {
    key,
    kind: "direct",
    label: key,
    agentId: "main",
    updatedAt: null,
    isPinned: false,
    unread: false,
    unreadAgentCount: 0,
    pinLabel: null,
  } as TaggedSessionRow;
}

type Props = {
  serverPinnedSessions: TaggedSessionRow[];
  allServerPinnedKeys?: ReadonlySet<string>;
  sessions: TaggedSessionRow[];
  pinnedOrder: string[];
};

function renderPinning(initial: Props) {
  const availableSessionsRef = createRef<Map<string, TaggedSessionRow>>() as RefObject<Map<string, TaggedSessionRow>>;
  const refetch = vi.fn();
  const hook = renderHook((props: Props) => {
    (availableSessionsRef as { current: Map<string, TaggedSessionRow> }).current = new Map(
      [...props.sessions, ...props.serverPinnedSessions].map((row) => [row.key, row]),
    );
    return useChatPinning({
      ...props,
      availableSessionsRef,
      refetch,
      setBusyKeys: () => undefined,
    });
  }, { initialProps: initial, wrapper });
  return { ...hook, refetch };
}

beforeEach(() => {
  request.mockReset().mockResolvedValue({ ok: true, payload: { ok: true } });
});

describe("sidebar pin state (#766)", () => {
  // Ticket 3313: a chat pinned from the ordinary list showed in Pinned for a
  // moment, then vanished from the whole sidebar, because the pinned list the
  // server returned did not include it. Opened through Search and unpinned
  // from its own menu, it then came back INTO Pinned: the optimistic pin was
  // still held, since it only cleared once the server's pinned list named it.
  it("drops an optimistic pin once neither list holds the chat, so a later unpin cannot resurrect it", async () => {
    const target = chat("agent:main:subagent:ordinary-child");
    const other = chat("agent:main:aa:other");
    const { result, rerender } = renderPinning({
      serverPinnedSessions: [],
      sessions: [target, other],
      pinnedOrder: [],
    });

    await act(async () => { await result.current.pinChats([target.key]); });
    expect(request).toHaveBeenCalledWith("session_index.pin", expect.objectContaining({ sessionKey: target.key }));
    expect(result.current.effectivePinnedKeys.has(target.key)).toBe(true);

    // The refetch after the pin: the ordinary list no longer carries a pinned
    // chat, and this pinned list does not carry it either.
    rerender({ serverPinnedSessions: [], sessions: [other], pinnedOrder: [] });
    // Unpinned from the chat's own menu: the ordinary list carries it again.
    rerender({ serverPinnedSessions: [], sessions: [target, other], pinnedOrder: [] });

    expect(result.current.effectivePinnedKeys.has(target.key)).toBe(false);
    expect(result.current.pinnedSessions.map((row) => row.key)).not.toContain(target.key);
  });

  it("keeps an optimistic pin while the chat is still loaded and the server has not answered", async () => {
    const target = chat("agent:main:aa:target");
    const { result, rerender } = renderPinning({
      serverPinnedSessions: [],
      sessions: [target],
      pinnedOrder: [],
    });

    await act(async () => { await result.current.pinChats([target.key]); });
    rerender({ serverPinnedSessions: [], sessions: [target], pinnedOrder: [] });

    expect(result.current.effectivePinnedKeys.has(target.key)).toBe(true);
    expect(result.current.pinnedSessions.map((row) => row.key)).toEqual([target.key]);
  });
});

describe("pinned order across scopes (#761)", () => {
  // A chat pinned under one project is not in the All projects order, which
  // is a separate preference. It used to rank after every ordered pin, so with
  // six or more ordered pins it sat below the "Show" cut and looked missing.
  it("puts a pin the stored order does not know above the ordered pins", () => {
    const ordered = ["a", "b", "c", "d", "e", "f"].map(chat);
    const pinnedElsewhere = chat("pinned-in-a-project");
    const { result } = renderPinning({
      serverPinnedSessions: [ordered[3], pinnedElsewhere, ...ordered.slice(0, 3), ...ordered.slice(4)],
      sessions: [],
      pinnedOrder: ["a", "b", "c", "d", "e", "f", "unpinned-long-ago"],
    });

    expect(result.current.pinnedSessions.map((row) => row.key)).toEqual([
      "pinned-in-a-project",
      "a",
      "b",
      "c",
      "d",
      "e",
      "f",
    ]);
  });

  it("marks pinned rows arriving in sessions as pinned in effectivePinnedKeys without altering pinnedSessions order", () => {
    const ordered = ["a", "b", "c", "d", "e", "f"].map((key) => ({ ...chat(key), isPinned: true }));
    const beyondPinnedLimit = { ...chat("pin-205"), isPinned: true };
    const { result } = renderPinning({
      serverPinnedSessions: ordered,
      sessions: [beyondPinnedLimit, chat("regular")],
      pinnedOrder: ordered.map((row) => row.key),
    });

    expect(result.current.effectivePinnedKeys.has("pin-205")).toBe(true);
    expect(result.current.effectivePinnedKeys.has("regular")).toBe(false);
    expect(result.current.pinnedSessions.map((row) => row.key)).toEqual(["a", "b", "c", "d", "e", "f"]);
  });

  it("keeps read pins known as pinned when a filter hides them from Pinned, so their menu never offers Pin", async () => {
    const unreadPin = { ...chat("pin-unread"), isPinned: true, unread: true, unreadAgentCount: 1 };
    const readPin = { ...chat("pin-read"), isPinned: true, unread: false, unreadAgentCount: 0 };
    const { result } = renderPinning({
      serverPinnedSessions: [unreadPin],
      allServerPinnedKeys: new Set([unreadPin.key, readPin.key]),
      sessions: [],
      pinnedOrder: [readPin.key, unreadPin.key],
    });

    expect(result.current.pinnedSessions.map((row) => row.key)).toEqual([unreadPin.key]);
    expect(result.current.effectivePinnedKeys.has(readPin.key)).toBe(true);

    await act(async () => { await result.current.unpinChats([readPin.key]); });
    expect(request).toHaveBeenCalledWith("session_index.unpin", { sessionKey: readPin.key });
    expect(result.current.effectivePinnedKeys.has(readPin.key)).toBe(false);

    const source = readFileSync("src/components/sidebar/recent-chats/SidebarRecentChats.tsx", "utf8");
    expect(source).toContain("allServerPinnedKeys");
  });
});
