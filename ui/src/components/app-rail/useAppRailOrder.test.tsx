/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAIN_NAV } from "@/components/nav/nav-tree";
import type { GatewayClient } from "@/gateway/client";
import { GatewayContext } from "@/gateway/store";
import { readSavedRail } from "./app-rail-api";
import { appRailGroups } from "./app-rail-entries";
import { SETTINGS_ENTRY_ID, type AppRailChange } from "./app-rail-order";
import type { AppRailZone } from "./app-rail-types";
import { resetAppRailOrderForTests, useAppRailOrder } from "./useAppRailOrder";

const { toastError } = vi.hoisted(() => ({ toastError: vi.fn() }));
vi.mock("sonner", () => ({ toast: { error: toastError } }));

type Sent = {
  method: string;
  params: Record<string, unknown>;
  answer: (payload: unknown, ok?: boolean) => Promise<void>;
  fail: (error: Error) => Promise<void>;
};

/** A gateway whose answers and connection state the test drives step by step. */
function fakeGateway() {
  const sent: Sent[] = [];
  const listeners = new Set<() => void>();
  const statusListeners = new Set<(status: "connected" | "disconnected") => void>();
  let status: "connected" | "disconnected" = "connected";
  const gateway = {
    get status() {
      return status;
    },
    error: null,
    onStatus: (listener: (next: "connected" | "disconnected") => void) => {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
    on: (event: string, listener: () => void) => {
      if (event === "apps.changed") listeners.add(listener);
      return () => listeners.delete(listener);
    },
    request: (method: string, params: Record<string, unknown>) =>
      new Promise((resolve, reject) => {
        sent.push({
          method,
          params,
          answer: (payload, ok = true) => act(async () => resolve(ok ? { ok, payload } : { ok, error: { message: payload } })),
          fail: (error) => act(async () => reject(error)),
        });
      }),
  };
  return {
    gateway: gateway as unknown as GatewayClient,
    sent,
    changedElsewhere: () => act(async () => listeners.forEach((listener) => listener())),
    setStatus: (next: "connected" | "disconnected") =>
      act(async () => {
        status = next;
        statusListeners.forEach((listener) => listener(next));
      }),
  };
}

const project = (id: string, name: string) => ({ id, name, avatar: { kind: "initials" as const } });
const [HARBOUR, ORCHARD, KILN] = [project("harbour", "Harbour"), project("orchard", "Orchard"), project("kiln", "Kiln")];
const GROUPS = appRailGroups({
  nav: MAIN_NAV,
  ownPages: [],
  pathname: "/",
  chatsTo: "/",
  projects: { current: null, pinned: [HARBOUR, ORCHARD, KILN] },
  unreadChats: null,
  inboxBadge: null,
  trashCount: 0,
});

const BUILTINS = new Set(["inbox", "chats", "dashboard"]);
const line = (ref: string, zone: AppRailZone) => ({ kind: BUILTINS.has(ref) ? "builtin" : "project", ref, zone, addedBy: "person" });
const order = (top: string[], bottom: string[]) => ({
  entries: [...top.map((ref) => line(ref, "top")), ...bottom.map((ref) => line(ref, "bottom"))],
});
const toFront = (ref: string, before: string, zone: AppRailZone = "top"): AppRailChange => ({
  op: "move",
  entry: { kind: BUILTINS.has(ref) ? "builtin" : "project", ref },
  zone,
  before: { kind: BUILTINS.has(before) ? "builtin" : "project", ref: before },
});

function mount() {
  const fake = fakeGateway();
  const wrapper = ({ children }: { children: ReactNode }) => <GatewayContext.Provider value={fake.gateway}>{children}</GatewayContext.Provider>;
  const view = renderHook(() => useAppRailOrder(), { wrapper });
  return {
    ...fake,
    top: () => view.result.current.order(GROUPS).top.map((entry) => entry.name),
    bottom: () => view.result.current.order(GROUPS).bottom.map((entry) => entry.name),
    change: (next: AppRailChange) => {
      let made: Promise<boolean> = Promise.resolve(false);
      act(() => {
        made = view.result.current.change(next);
      });
      return made;
    },
    unmount: view.unmount,
  };
}

beforeEach(() => {
  resetAppRailOrderForTests();
  toastError.mockClear();
});
afterEach(cleanup);

describe("the saved order across two zones", () => {
  it("starts with top Chats, Inbox and bottom Dashboard until read, and stands from the first frame when mounted again", async () => {
    const first = mount();
    expect(first.top()).toEqual(["Chats", "Inbox"]);
    expect(first.bottom()).toEqual(["Dashboard"]);
    expect(first.sent.map(({ method }) => method)).toEqual(["apps.rail.get"]);
    await first.sent[0].answer(order(["kiln", "chats", "inbox"], ["harbour", "dashboard"]));
    expect(first.top()).toEqual(["Kiln", "Chats", "Inbox"]);
    expect(first.bottom()).toEqual(["Harbour", "Dashboard"]);
    first.unmount();
    const again = mount();
    expect(again.top()).toEqual(["Kiln", "Chats", "Inbox"]);
    expect(again.bottom()).toEqual(["Harbour", "Dashboard"]);
  });

  it("keeps his order intact across a dropped connection and a failed reconnect read, never drawing the default over it", async () => {
    const rail = mount();
    await rail.sent[0].answer(order(["chats", "inbox", "harbour"], ["orchard", "dashboard"]));
    await rail.setStatus("disconnected");
    expect(rail.top()).toEqual(["Chats", "Inbox", "Harbour"]);
    expect(rail.bottom()).toEqual(["Orchard", "Dashboard"]);

    await rail.setStatus("connected");
    await rail.sent[1].answer("temporary failure", false);
    expect(rail.top()).toEqual(["Chats", "Inbox", "Harbour"]);
    expect(rail.bottom()).toEqual(["Orchard", "Dashboard"]);
    expect(toastError).not.toHaveBeenCalled();
  });

  it("follows a change made elsewhere", async () => {
    const rail = mount();
    await rail.sent[0].answer(order(["inbox", "chats"], ["dashboard"]));
    await rail.changedElsewhere();
    await rail.sent[1].answer(order(["inbox", "chats", "orchard"], ["dashboard"]));
    expect(rail.top()).toEqual(["Inbox", "Chats", "Orchard"]);
  });
});

describe("a move within and across zones", () => {
  const initial = order(["inbox", "chats", "harbour", "orchard", "kiln"], ["dashboard"]);

  it("is drawn at once across zones, sent as one change with zone, and stays the same after the answer", async () => {
    const rail = mount();
    await rail.sent[0].answer(initial);
    const moveToBottomEnd: AppRailChange = {
      op: "move",
      entry: { kind: "project", ref: "kiln" },
      zone: "bottom",
      before: SETTINGS_ENTRY_ID,
    };
    const made = rail.change(moveToBottomEnd);
    expect(rail.top()).toEqual(["Inbox", "Chats", "Harbour", "Orchard"]);
    expect(rail.bottom()).toEqual(["Dashboard", "Kiln"]);
    expect(rail.sent[1]).toMatchObject({
      method: "apps.rail.update",
      params: { op: "move", kind: "project", ref: "kiln", zone: "bottom", before: { kind: "builtin", ref: "settings" } },
    });
    await rail.sent[1].answer({ ok: true, ...order(["inbox", "chats", "harbour", "orchard"], ["dashboard", "kiln"]) });
    expect(await made).toBe(true);
    expect(rail.top()).toEqual(["Inbox", "Chats", "Harbour", "Orchard"]);
    expect(rail.bottom()).toEqual(["Dashboard", "Kiln"]);
  });

  it.each([
    ["refused", (sent: Sent) => sent.answer({ ok: false, code: "not_found", message: "That entry isn't there to move." }), "That entry isn't there to move."],
    ["not sent", (sent: Sent) => sent.fail(new Error("Not connected")), "Not connected"],
  ])("goes back to its original zone when it is %s, and says why", async (_, end, message) => {
    const rail = mount();
    await rail.sent[0].answer(initial);
    const made = rail.change({ op: "move", entry: { kind: "project", ref: "kiln" }, zone: "bottom" });
    expect(rail.bottom()).toEqual(["Kiln", "Dashboard"]);
    await end(rail.sent[1]);
    expect(await made).toBe(false);
    expect(rail.top()).toEqual(["Inbox", "Chats", "Harbour", "Orchard", "Kiln"]);
    expect(rail.bottom()).toEqual(["Dashboard"]);
    expect(toastError.mock.calls).toEqual([[message]]);
  });

  it("does not flicker when a second move is made before the first is saved", async () => {
    const rail = mount();
    await rail.sent[0].answer(initial);
    void rail.change(toFront("kiln", "harbour"));
    void rail.change(toFront("orchard", "kiln"));
    expect(rail.top()).toEqual(["Inbox", "Chats", "Orchard", "Kiln", "Harbour"]);
    await rail.sent[1].answer({ ok: true, ...order(["inbox", "chats", "kiln", "harbour", "orchard"], ["dashboard"]) });
    expect(rail.top()).toEqual(["Inbox", "Chats", "Orchard", "Kiln", "Harbour"]);
    await rail.sent[2].answer({ ok: true, ...order(["inbox", "chats", "orchard", "kiln", "harbour"], ["dashboard"]) });
    expect(rail.top()).toEqual(["Inbox", "Chats", "Orchard", "Kiln", "Harbour"]);
  });

  it("is not undone by a read that began before it was saved", async () => {
    const rail = mount();
    await rail.sent[0].answer(initial);
    await rail.changedElsewhere();
    void rail.change(toFront("kiln", "harbour"));
    await rail.sent[2].answer({ ok: true, ...order(["inbox", "chats", "kiln", "harbour", "orchard"], ["dashboard"]) });
    await rail.sent[1].answer(initial);
    expect(rail.top()).toEqual(["Inbox", "Chats", "Kiln", "Harbour", "Orchard"]);
    expect(rail.sent[3].method).toBe("apps.rail.get");
  });
});

describe("readSavedRail", () => {
  it("keeps zones, accepts lines without zones, drops unknown kinds, malformed lines, repeats, and retired/fixed built-ins", () => {
    const good = { kind: "page", ref: "tides", zone: "bottom" };
    const noZone = { kind: "project", ref: "harbour" };
    const entries = [
      good,
      noZone,
      null,
      { kind: "widget", ref: "x", zone: "top" },
      { kind: "chat" },
      { ...good, zone: "top", hidden: true },
      { kind: "builtin", ref: "search", hidden: true, addedBy: "system" },
      { kind: "builtin", ref: "all" },
      { kind: "builtin", ref: "manage" },
      { kind: "builtin", ref: "settings", zone: "bottom" },
      { kind: "builtin", ref: "dashboard", zone: "bottom", hidden: true, addedBy: "person" },
    ];
    expect(readSavedRail({ entries })).toEqual([
      good,
      noZone,
      { kind: "builtin", ref: "dashboard", zone: "bottom", hidden: true },
    ]);
    for (const payload of [undefined, null, "x", { entries: {} }, { entries: [] }]) {
      expect(readSavedRail(payload)).toEqual([]);
    }
  });
});
