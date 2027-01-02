/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "@/gateway/client";
import { GatewayContext } from "@/gateway/store";
import { useRailChats } from "./useRailChats";

const events = vi.hoisted(() => ({ handler: null as ((event: unknown) => void) | null }));
vi.mock("@/gateway/useOrchestrationEvents", () => ({
  useOrchestrationEvents: (handler: (event: unknown) => void) => {
    events.handler = handler;
  },
}));
vi.mock("@/hooks/useChatsNeedingYou", () => ({ useChatsNeedingYou: () => new Set<string>() }));

const [FAIR, TIDES] = ["agent:marlow:aa:fair-1", "agent:wren:aa:tides-2"];
type Row = Record<string, unknown>;
const row = (sessionKey: string, over: Row = {}): Row => ({ sessionKey, agentId: "marlow", title: "Summer fair plans", unreadAgentCount: 0, avatarKind: "initials", avatarValue: null, ...over });
const icon = (value: string) => ({ avatarKind: "icon", avatarValue: value });
const changed = (action: string, entityId = FAIR) => act(async () => events.handler?.({ type: "session_index.updated", entityId, payload: { action } }));

/** `listed` is what the chat list's read answers, `every` what the read of any chat does. */
function stand(listed: Record<string, Row>, every: Record<string, Row> = {}) {
  const answer = (method: string, key: string) => ({ ok: true, payload: { session: (method === "sidebar.chats.get" ? listed : every)[key] ?? null } });
  const request = vi.fn(async (method: string, params: { sessionKey: string }): Promise<unknown> => answer(method, params.sessionKey));
  let say: (status: string) => void = () => {};
  const gateway = {
    status: "connected",
    error: null,
    onStatus: (listener: (status: string) => void) => {
      say = listener;
      return () => {};
    },
    on: () => () => {},
    request,
  };
  const wrapper = ({ children }: { children: ReactNode }) => (
    <GatewayContext.Provider value={gateway as unknown as GatewayClient}>{children}</GatewayContext.Provider>
  );
  const mount = async (keys = [FAIR]) => {
    const view = renderHook((asked: string[]) => useRailChats(asked), { wrapper, initialProps: keys });
    const first = view.result.current;
    await act(async () => {});
    return { first, chats: () => view.result.current, ask: (next: string[]) => act(async () => view.rerender(next)), unmount: view.unmount };
  };
  const reads = () => request.mock.calls.map(([method, params]) => `${method} ${params.sessionKey}`);
  return { listed, every, request, answer, mount, reads, status: (next: string) => act(async () => { gateway.status = next; say(next); }) };
}

const tab = (state: "hidden" | "visible") =>
  act(async () => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
    document.dispatchEvent(new Event("visibilitychange"));
  });

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("the chats on the rail", () => {
  it("come from the chat list's read of one chat, with the picture", async () => {
    const world = stand({ [FAIR]: row(FAIR, { ...icon("lucide:brain"), unreadAgentCount: 2 }) });
    const rail = await world.mount();
    expect(rail.chats()).toEqual([{ sessionKey: FAIR, title: "Summer fair plans", agentId: "marlow", avatarKind: "icon", avatarValue: "lucide:brain", picture: { kind: "icon-ref", value: "lucide:brain" }, unread: 2, needsYou: false }]);
    expect(world.reads()).toEqual([`sidebar.chats.get ${FAIR}`]);
  });

  it("show a changed picture at once, reading that one chat and no other", async () => {
    const world = stand({ [FAIR]: row(FAIR), [TIDES]: row(TIDES) });
    const rail = await world.mount([FAIR, TIDES]);
    expect(rail.chats()[0].picture).toEqual({ kind: "letters" });
    world.request.mockClear();
    world.listed[FAIR] = row(FAIR, icon("lucide:brain"));
    await changed("picture");
    expect(rail.chats()[0].picture).toEqual({ kind: "icon-ref", value: "lucide:brain" });
    world.listed[FAIR] = row(FAIR);
    await changed("picture");
    expect(rail.chats()[0].picture).toEqual({ kind: "letters" });
    expect(world.reads()).toEqual([`sidebar.chats.get ${FAIR}`, `sidebar.chats.get ${FAIR}`]);
  });

  it("read a chat once more when it changed during a read, however often it did", async () => {
    const world = stand({ [FAIR]: row(FAIR) });
    const rail = await world.mount();
    world.request.mockClear();
    let letGo = () => {};
    const old = world.answer("sidebar.chats.get", FAIR);
    world.request.mockImplementationOnce(() => new Promise((resolve) => { letGo = () => resolve(old); }));
    await changed("message");
    world.listed[FAIR] = row(FAIR, icon("lucide:brain"));
    for (let n = 0; n < 40; n += 1) await changed("picture");
    expect(world.request).toHaveBeenCalledTimes(1);
    await act(async () => letGo());
    expect(world.request).toHaveBeenCalledTimes(2);
    expect(rail.chats()[0].picture).toEqual({ kind: "icon-ref", value: "lucide:brain" });
  });

  it("keep a hidden chat with its picture from session_index.get, and drop one in the Trash", async () => {
    const world = stand({}, { [FAIR]: row(FAIR, { isArchived: true, unreadAgentCount: 1, ...icon("lucide:brain") }), [TIDES]: row(TIDES, { trashed: true }) });
    const rail = await world.mount([FAIR, TIDES]);
    expect(rail.chats()).toEqual([
      expect.objectContaining({
        sessionKey: FAIR,
        title: "Summer fair plans",
        avatarKind: "icon",
        avatarValue: "lucide:brain",
        picture: { kind: "icon-ref", value: "lucide:brain" },
        unread: 1,
      }),
    ]);
    world.every[FAIR] = row(FAIR, { deletedAt: "2026-12-24T10:00:00.000Z" });
    await changed("delete");
    expect(rail.chats()).toEqual([]);
  });

  it("keep what stands when a read fails", async () => {
    const world = stand({ [FAIR]: row(FAIR, icon("lucide:brain")) });
    const rail = await world.mount();
    world.request.mockResolvedValueOnce({ ok: false });
    await changed("message");
    expect(rail.chats()[0].picture).toEqual({ kind: "icon-ref", value: "lucide:brain" });
  });

  it("stand at once in a rail drawn anew, as the phone's drawer is", async () => {
    const world = stand({ [FAIR]: row(FAIR) });
    (await world.mount()).unmount();
    expect((await world.mount()).first.map((chat) => chat.sessionKey)).toEqual([FAIR]);
  });

  it("are read when one is added, not when they are moved, and all again after a lost connection", async () => {
    const world = stand({ [FAIR]: row(FAIR), [TIDES]: row(TIDES) });
    const rail = await world.mount();
    world.request.mockClear();
    await rail.ask([FAIR, TIDES]);
    expect(world.reads()).toEqual([`sidebar.chats.get ${TIDES}`]);
    await rail.ask([TIDES, FAIR]);
    expect(world.request).toHaveBeenCalledTimes(1);
    await world.status("disconnected");
    await world.status("connected");
    expect(world.reads().slice(1).sort()).toEqual([`sidebar.chats.get ${FAIR}`, `sidebar.chats.get ${TIDES}`]);
  });

  it("are read again after a connection lost in a hidden tab only once it is shown, when changes are told again", async () => {
    const world = stand({ [FAIR]: row(FAIR) });
    const rail = await world.mount();
    world.request.mockClear();
    await tab("hidden");
    await world.status("disconnected");
    await world.status("connected");
    expect(world.request).not.toHaveBeenCalled();
    world.listed[FAIR] = row(FAIR, icon("lucide:brain"));
    await tab("visible");
    expect(world.reads()).toEqual([`sidebar.chats.get ${FAIR}`]);
    expect(rail.chats()[0].picture).toEqual({ kind: "icon-ref", value: "lucide:brain" });
    await tab("hidden");
    await tab("visible");
    expect(world.request).toHaveBeenCalledTimes(1);
  });

  it("don't take the late answer to a rail that has closed for the newer one", async () => {
    const world = stand({ [FAIR]: row(FAIR) });
    let letGo = () => {};
    const old = world.answer("sidebar.chats.get", FAIR);
    world.request.mockImplementationOnce(() => new Promise((resolve) => { letGo = () => resolve(old); }));
    (await world.mount()).unmount();
    world.listed[FAIR] = row(FAIR, icon("lucide:brain"));
    const rail = await world.mount();
    await act(async () => letGo());
    expect(rail.chats()[0].picture).toEqual({ kind: "icon-ref", value: "lucide:brain" });
    expect(world.request).toHaveBeenCalledTimes(2);
  });
});
