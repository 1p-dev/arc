/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAIN_NAV } from "@/components/nav/nav-tree";
import type { GatewayClient } from "@/gateway/client";
import { GatewayContext } from "@/gateway/store";
import { readSavedRail } from "./app-rail-api";
import { appRailGroups } from "./app-rail-entries";
import type { AppRailChange } from "./app-rail-order";
import { resetAppRailOrderForTests, useAppRailOrder } from "./useAppRailOrder";

const { toastError } = vi.hoisted(() => ({ toastError: vi.fn() }));
vi.mock("sonner", () => ({ toast: { error: toastError } }));

type Sent = { method: string; params: Record<string, unknown>; answer: (payload: unknown, ok?: boolean) => Promise<void>; fail: (error: Error) => Promise<void> };

/** A gateway whose answers the test gives one by one, in the order it likes. */
function fakeGateway() {
  const sent: Sent[] = [];
  const listeners = new Set<() => void>();
  const gateway = {
    status: "connected",
    error: null,
    onStatus: () => () => {},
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
  return { gateway: gateway as unknown as GatewayClient, sent, changedElsewhere: () => act(async () => listeners.forEach((listener) => listener())) };
}

const project = (id: string, name: string) => ({ id, name, avatar: { kind: "initials" as const } });
const [HARBOUR, ORCHARD, KILN] = [project("harbour", "Harbour"), project("orchard", "Orchard"), project("kiln", "Kiln")];
const GROUPS = appRailGroups({
  nav: MAIN_NAV,
  ownPages: [],
  pathname: "/",
  chatsTo: "/",
  searchTo: "/search",
  projects: { current: null, pinned: [HARBOUR, ORCHARD, KILN] },
  unreadChats: null,
  inboxBadge: null,
  trashCount: 0,
});

const line = (ref: string) => ({ kind: ref === "all" ? "builtin" : "project", ref, addedBy: "person" });
const order = (...refs: string[]) => ({ entries: refs.map(line) });
const toFront = (ref: string, before: string): AppRailChange => ({ op: "move", entry: { kind: "project", ref }, before: { kind: "project", ref: before } });

function mount() {
  const fake = fakeGateway();
  const wrapper = ({ children }: { children: ReactNode }) => <GatewayContext.Provider value={fake.gateway}>{children}</GatewayContext.Provider>;
  const view = renderHook(() => useAppRailOrder(), { wrapper });
  return {
    ...fake,
    middle: () => view.result.current.order(GROUPS).middle.map((entry) => entry.name),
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

describe("the saved order", () => {
  it("starts with only All until it is read, and stands from the first frame when mounted again", async () => {
    const first = mount();
    expect(first.middle()).toEqual(["All"]);
    expect(first.sent.map(({ method }) => method)).toEqual(["apps.rail.get"]);
    await first.sent[0].answer(order("kiln", "all", "harbour", "orchard"));
    expect(first.middle()).toEqual(["Kiln", "All", "Harbour", "Orchard"]);
    first.unmount();
    expect(mount().middle()).toEqual(["Kiln", "All", "Harbour", "Orchard"]);
  });

  it("stays as it is when it cannot be read, without a notice", async () => {
    const rail = mount();
    await rail.sent[0].answer("unknown method", false);
    expect(rail.middle()).toEqual(["All"]);
    expect(toastError).not.toHaveBeenCalled();
  });

  it("follows a change made elsewhere", async () => {
    const rail = mount();
    await rail.sent[0].answer(order());
    await rail.changedElsewhere();
    await rail.sent[1].answer(order("orchard"));
    expect(rail.middle()).toEqual(["Orchard", "All"]);
  });
});

describe("a move", () => {
  const initial = order("all", "harbour", "orchard", "kiln");

  it("is drawn at once and sent as one change", async () => {
    const rail = mount();
    await rail.sent[0].answer(initial);
    const made = rail.change(toFront("kiln", "harbour"));
    expect(rail.middle()).toEqual(["All", "Kiln", "Harbour", "Orchard"]);
    expect(rail.sent[1]).toMatchObject({
      method: "apps.rail.update",
      params: { op: "move", kind: "project", ref: "kiln", before: { kind: "project", ref: "harbour" } },
    });
    await rail.sent[1].answer({ ok: true, ...order("all", "kiln", "harbour", "orchard") });
    expect(await made).toBe(true);
    expect(rail.middle()).toEqual(["All", "Kiln", "Harbour", "Orchard"]);
  });

  it.each([
    ["refused", (sent: Sent) => sent.answer({ ok: false, code: "not_found", message: "That entry isn't there to move." }), "That entry isn't there to move."],
    ["not sent", (sent: Sent) => sent.fail(new Error("Not connected")), "Not connected"],
  ])("goes back when it is %s, and says why", async (_, end, message) => {
    const rail = mount();
    await rail.sent[0].answer(initial);
    const made = rail.change(toFront("kiln", "harbour"));
    await end(rail.sent[1]);
    expect(await made).toBe(false);
    expect(rail.middle()).toEqual(["All", "Harbour", "Orchard", "Kiln"]);
    expect(toastError.mock.calls).toEqual([[message]]);
  });

  it("does not flicker when a second one is made before the first is saved", async () => {
    const rail = mount();
    await rail.sent[0].answer(initial);
    void rail.change(toFront("kiln", "harbour"));
    void rail.change(toFront("orchard", "kiln"));
    expect(rail.middle()).toEqual(["All", "Orchard", "Kiln", "Harbour"]);
    await rail.sent[1].answer({ ok: true, ...order("all", "kiln", "harbour", "orchard") });
    expect(rail.middle()).toEqual(["All", "Orchard", "Kiln", "Harbour"]);
    await rail.sent[2].answer({ ok: true, ...order("all", "orchard", "kiln", "harbour") });
    expect(rail.middle()).toEqual(["All", "Orchard", "Kiln", "Harbour"]);
  });

  it("is not undone by a read that began before it was saved", async () => {
    const rail = mount();
    await rail.sent[0].answer(initial);
    await rail.changedElsewhere();
    void rail.change(toFront("kiln", "harbour"));
    await rail.sent[2].answer({ ok: true, ...order("all", "kiln", "harbour", "orchard") });
    await rail.sent[1].answer(initial);
    expect(rail.middle()).toEqual(["All", "Kiln", "Harbour", "Orchard"]);
    // It reads again instead, in case something else had changed as well.
    expect(rail.sent[3].method).toBe("apps.rail.get");
  });
});

describe("readSavedRail", () => {
  it("drops a bad line or a repeat alone, and reads anything else as no order", () => {
    const good = { kind: "page", ref: "tides" };
    const entries = [good, null, { kind: "widget", ref: "x" }, { kind: "chat" }, { ...good, hidden: true }, { kind: "builtin", ref: "search", hidden: true, addedBy: "system" }];
    expect(readSavedRail({ entries })).toEqual([good, { kind: "builtin", ref: "search", hidden: true }]);
    for (const payload of [undefined, null, "x", { entries: {} }]) expect(readSavedRail(payload)).toEqual([]);
  });
});
