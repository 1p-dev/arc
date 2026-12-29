/** @vitest-environment jsdom */

/**
 * The chat list keeps still under a hand, and brings the open chat into view once (the screen never
 * moves under input). The list itself is too heavy to mount, so the rules and the hooks are tested here, and
 * `e2e/chat-list-keeps-still.spec.ts` measures the real list.
 */
import { act, cleanup, renderHook } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { holdFolderRows, holdRows, holdTeam } from "@/components/sidebar/recent-chats/list-hold";
import { HAND_OFF_MS, useHandOnList } from "@/components/sidebar/recent-chats/useHandOnList";
import { useHeld } from "@/components/sidebar/recent-chats/useHeld";
import { useHeldTeam, useNoteShownTeams } from "@/components/sidebar/recent-chats/useHeldTeam";
import { OPEN_ROW_SETTLE_MS, useOpenRowInView } from "@/components/sidebar/recent-chats/useOpenRowInView";
import type { SessionTeam } from "@/hooks/useSessionTeam";

type TestRow = { key: string; updatedAt: number; text?: string };
const row = (key: string, updatedAt: number, text?: string): TestRow => ({ key, updatedAt, ...(text ? { text } : {}) });
const keys = (rows: readonly { key: string }[]) => rows.map((each) => each.key);
const NONE: ReadonlySet<string> = new Set();

describe("the rows under a hand", () => {
  const shown = [row("a", 30), row("b", 20), row("c", 10)];

  it("keep their order and their time, while their text goes on", () => {
    const held = holdRows(shown, [row("c", 40, "new"), row("a", 30), row("b", 20)], new Set(["a", "b", "c"]), true);
    expect(held).toEqual([row("a", 30), row("b", 20), row("c", 10, "new")]);
  });

  it("let a new chat above wait, add rows below, and drop a chat that is gone", () => {
    expect(keys(holdRows(shown, [row("new", 50), ...shown], NONE, true))).toEqual(["a", "b", "c"]);
    expect(keys(holdRows(shown, [...shown, row("d", 5)], NONE, true))).toEqual(["a", "b", "c", "d"]);
    expect(keys(holdRows(shown, [row("a", 30), row("c", 10)], NONE, true))).toEqual(["a", "c"]);
  });

  it("take a chat the list held already at once, since the person moved it between sections", () => {
    expect(keys(holdRows(shown, [row("a", 30), row("unpinned", 25), row("b", 20), row("c", 10)], new Set(["unpinned"]), true)))
      .toEqual(["a", "unpinned", "b", "c"]);
    // Pinned has the person's own order, not the time's.
    expect(keys(holdRows(shown, [row("a", 30), row("pinned", 1), row("b", 20), row("c", 10)], new Set(["pinned"]), false)))
      .toEqual(["a", "pinned", "b", "c"]);
  });

  it("are the live rows themselves when nothing has to wait", () => {
    const live = [row("a", 30, "new"), row("b", 20), row("c", 10)];
    expect(holdRows(shown, live, NONE, true)).toBe(live);
  });

  it("are held folder by folder, and a folder opened meanwhile has its rows at once", () => {
    const held = holdFolderRows(
      new Map([["one", shown]]),
      new Map([["one", [row("c", 40), row("a", 30), row("b", 20)]], ["two", [row("x", 2), row("y", 1)]]]),
      NONE,
    );
    expect(keys(held.get("one")!)).toEqual(["a", "b", "c"]);
    expect(keys(held.get("two")!)).toEqual(["x", "y"]);
  });
});

const team = (current: string, helpers: string[], moreCount: number) => ({
  rootKey: current,
  leads: [],
  current: { key: current },
  helpers: { active: helpers.map((key) => ({ key })), moreCount },
}) as unknown as SessionTeam;

describe("the open chat's helpers under a hand", () => {
  const shownAs = (held: SessionTeam | null) => [keys(held!.helpers.active), held!.helpers.moreCount];

  it("keep their order, and one pushed out by a newer one stays", () => {
    expect(shownAs(holdTeam(team("lead", ["a", "b"], 3), team("lead", ["new", "a"], 4)))).toEqual([["a", "b"], 4]);
  });

  it("get no More helpers row for the one that waits", () => {
    expect(shownAs(holdTeam(team("lead", ["a"], 0), team("lead", ["new", "a"], 0)))).toEqual([["a"], 0]);
  });

  it("are another chat's as soon as that one is open", () => {
    const other = team("other", ["x"], 0);
    expect(holdTeam(team("lead", ["a"], 0), other)).toBe(other);
  });
});

describe("the teams the list draws", () => {
  /** The open chat's team and its root's, as the list reads them. */
  function openTeams(first: { open: SessionTeam | null; root: SessionTeam | null; holding: boolean }) {
    return renderHook(({ open, root, holding }: typeof first) => {
      const shown = useRef<ReadonlyMap<string, SessionTeam>>(new Map());
      const held = [useHeldTeam(open, holding, shown), useHeldTeam(root, holding, shown)];
      useNoteShownTeams(shown, holding, held);
      return held.map((each) => each && keys(each.helpers.active));
    }, { initialProps: first });
  }
  const older = team("lead", ["a", "b"], 0);
  const newer = team("lead", ["b", "a"], 0);

  it("keep their order when a helper is opened and the lead's team becomes the root's", () => {
    const { result, rerender } = openTeams({ open: older, root: null, holding: false });
    rerender({ open: newer, root: null, holding: true });
    expect(result.current[0]).toEqual(["a", "b"]);
    // The root's answer may take a moment.
    rerender({ open: team("a", [], 0), root: null, holding: true });
    rerender({ open: team("a", [], 0), root: newer, holding: true });
    expect(result.current[1]).toEqual(["a", "b"]);
    rerender({ open: team("a", [], 0), root: newer, holding: false });
    expect(result.current[1]).toEqual(["b", "a"]);
  });

  it("don't take an order from before the hand came", () => {
    const { result, rerender } = openTeams({ open: older, root: null, holding: false });
    rerender({ open: team("other", [], 0), root: null, holding: false });
    rerender({ open: newer, root: null, holding: true });
    expect(result.current[0]).toEqual(["b", "a"]);
  });
});

describe("useHeld", () => {
  it("applies the latest value in the render that ends the hold", () => {
    const { result, rerender } = renderHook(
      ({ live, holding }: { live: string; holding: boolean }) => useHeld(live, holding, (shown) => shown),
      { initialProps: { live: "one", holding: false } },
    );
    rerender({ live: "two", holding: true });
    expect(result.current).toBe("one");
    rerender({ live: "three", holding: true });
    expect(result.current).toBe("one");
    rerender({ live: "three", holding: false });
    expect(result.current).toBe("three");
  });
});

/** The list and something beside it, as the page has them. */
function page() {
  document.body.innerHTML = '<div id="list"><div id="row"></div></div><div id="outside"></div>';
  const at = (id: string) => document.getElementById(id)!;
  return { list: at("list"), row: at("row"), outside: at("outside") };
}
const send = (target: EventTarget, type: string, over: Record<string, unknown> = {}) =>
  act(() => { target.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), over)); });
/** One ref for the whole life of the hook, as the list has: a new one starts it over. */
function handOn(list: HTMLElement) {
  const listRef = { current: list };
  return renderHook(() => useHandOnList(listRef));
}
const pass = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] }); });
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  document.body.innerHTML = "";
});

describe("a hand on the list", () => {
  it("is a mouse resting on it, until a moment after it has left", () => {
    const { list, row: target, outside } = page();
    const { result } = handOn(list);
    expect(result.current).toBe(false);
    send(target, "pointermove", { pointerType: "mouse" });
    pass(60_000);
    expect(result.current).toBe(true);
    send(outside, "pointermove", { pointerType: "mouse" });
    pass(HAND_OFF_MS - 1);
    expect(result.current).toBe(true);
    pass(1);
    expect(result.current).toBe(false);
  });

  it("stays when the mouse is back within that moment", () => {
    const { list, row: target, outside } = page();
    const { result } = handOn(list);
    send(target, "pointermove", { pointerType: "mouse" });
    send(outside, "pointermove", { pointerType: "mouse" });
    pass(HAND_OFF_MS - 1);
    send(target, "pointermove", { pointerType: "mouse" });
    pass(60_000);
    expect(result.current).toBe(true);
  });

  it("is a finger that is down, and is let go though its row has left the page", () => {
    const { list, row: target } = page();
    const { result } = handOn(list);
    send(target, "touchstart", { touches: [{ target }] });
    pass(60_000);
    expect(result.current).toBe(true);
    target.remove();
    send(target, "touchend", { touches: [] });
    pass(HAND_OFF_MS);
    expect(result.current).toBe(false);
  });

  it("stays while a row's menu is open, but not for an unfolded folder", () => {
    const { list, row: target, outside } = page();
    const { result } = handOn(list);
    target.innerHTML = '<div data-state="open"></div><button aria-haspopup="menu" aria-expanded="true"></button>';
    send(target, "pointermove", { pointerType: "mouse" });
    send(outside, "pointermove", { pointerType: "mouse" });
    pass(HAND_OFF_MS * 5);
    expect(result.current).toBe(true);
    target.querySelector("button")!.setAttribute("aria-expanded", "false");
    pass(HAND_OFF_MS);
    expect(result.current).toBe(false);
  });
});

describe("a hand on the list, in the harder cases", () => {
  const start = () => {
    const places = page();
    const { result } = handOn(places.list);
    return { ...places, isOn: () => result.current };
  };
  const mouse = { pointerType: "mouse" };

  it("stays through a drag, though the browser says the pointer has left, until the drop", () => {
    const { row: target, outside, isOn } = start();
    send(target, "pointermove", mouse);
    send(target, "dragstart");
    send(document.documentElement, "pointerleave", mouse);
    pass(60_000);
    expect(isOn()).toBe(true);
    send(outside, "drop");
    pass(HAND_OFF_MS);
    expect(isOn()).toBe(false);
  });

  it("ends with the next pointer event when a dragged row left the page and no dragend came", () => {
    const { row: target, outside, isOn } = start();
    send(target, "dragstart");
    target.remove();
    send(outside, "pointermove", mouse);
    pass(HAND_OFF_MS);
    expect(isOn()).toBe(false);
  });

  it("comes with a menu that a key opened, and goes with it", () => {
    const { row: target, isOn } = start();
    send(target, "keydown");
    target.innerHTML = '<button aria-haspopup="menu" aria-expanded="true"></button>';
    pass(60_000);
    expect(isOn()).toBe(true);
    target.innerHTML = "";
    pass(HAND_OFF_MS);
    expect(isOn()).toBe(false);
  });

  it("isn't ended by a key while the mouse still rests there", () => {
    const { row: target, isOn } = start();
    send(target, "pointermove", mouse);
    send(target, "keydown");
    pass(60_000);
    expect(isOn()).toBe(true);
  });

  it("stays while a phone's sheet of the row's menu is open", () => {
    const { row: target, outside, isOn } = start();
    send(target, "touchstart", { touches: [{ target }] });
    outside.innerHTML = '<div data-vaul-drawer data-state="open"></div>';
    send(target, "touchend", { touches: [] });
    pass(60_000);
    expect(isOn()).toBe(true);
    outside.innerHTML = "";
    pass(HAND_OFF_MS);
    expect(isOn()).toBe(false);
  });

  it("ends when the tab is hidden, and a touch whose end was never heard doesn't keep the next one", () => {
    const { row: target, list, isOn } = start();
    const visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    send(target, "pointermove", mouse);
    send(document, "visibilitychange");
    pass(HAND_OFF_MS);
    expect(isOn()).toBe(false);
    visible.mockRestore();

    send(target, "touchstart", { touches: [{ target }] });
    send(list, "touchstart", { touches: [{ target: list }] });
    send(list, "touchend", { touches: [] });
    pass(HAND_OFF_MS);
    expect(isOn()).toBe(false);
  });
});

describe("the open chat's row after a load", () => {
  /** A list 400px tall whose open row lies at `rowTop` in its content. */
  function openList(rowTop: number) {
    const { list, row: open } = page();
    open.setAttribute("data-sidebar-navigation-current", "true");
    const place = { rowTop };
    const rect = (top: number, height: number) => ({ top, height, bottom: top + height }) as DOMRect;
    list.getBoundingClientRect = () => rect(0, 400);
    open.getBoundingClientRect = () => rect(place.rowTop - list.scrollTop, 56);
    const onScrolled = vi.fn();
    const view = renderHook(
      ({ loading, openKey }: { loading: boolean; openKey: string | null }) =>
        useOpenRowInView({ scrollRef: { current: list }, loading, openKey, onScrolled }),
      { initialProps: { loading: true, openKey: "chat" as string | null } },
    );
    return { list, place, onScrolled, rerender: view.rerender };
  }

  it("comes to the middle of the list, and again if rows push it down while the list settles", () => {
    const { list, place, onScrolled, rerender } = openList(1_000);
    expect(list.scrollTop).toBe(828);
    expect(onScrolled).toHaveBeenLastCalledWith(828);
    place.rowTop = 1_300;
    rerender({ loading: false, openKey: "chat" });
    expect(list.scrollTop).toBe(1_128);
  });

  it("leaves the list alone when the row is in view", () => {
    const { list, onScrolled } = openList(100);
    expect(list.scrollTop).toBe(0);
    expect(onScrolled).not.toHaveBeenCalled();
  });

  it.each([
    ["the list has settled", () => pass(OPEN_ROW_SETTLE_MS + 1), "chat"],
    ["the person has scrolled it", () => send(document.getElementById("list")!, "wheel"), "chat"],
    ["another chat is open", () => undefined, "other"],
  ])("never comes again once %s", (_when, happen, openKey) => {
    const { list, place, rerender } = openList(100);
    rerender({ loading: false, openKey: "chat" });
    happen();
    place.rowTop = 1_300;
    rerender({ loading: false, openKey });
    rerender({ loading: false, openKey: "chat" });
    expect(list.scrollTop).toBe(0);
  });

  it("also stops when the person presses a filter control in the fixed top above the scroller", () => {
    document.body.innerHTML = '<div data-sidebar-chat-list><div data-sidebar-list-top><button id="filter">All</button></div><div id="wrap"><div id="list"><div id="row" data-sidebar-navigation-current="true"></div></div></div></div>';
    const list = document.getElementById("list")!;
    const open = document.getElementById("row")!;
    const filter = document.getElementById("filter")!;
    const place = { rowTop: 100 };
    const rect = (top: number, height: number) => ({ top, height, bottom: top + height }) as DOMRect;
    list.getBoundingClientRect = () => rect(0, 400);
    open.getBoundingClientRect = () => rect(place.rowTop - list.scrollTop, 56);
    const onScrolled = vi.fn();
    const { rerender } = renderHook(
      ({ loading }: { loading: boolean }) => useOpenRowInView({ scrollRef: { current: list }, loading, openKey: "chat", onScrolled }),
      { initialProps: { loading: true } },
    );
    rerender({ loading: false });
    send(filter, "pointerdown");
    place.rowTop = 1_300;
    rerender({ loading: false });
    expect(list.scrollTop).toBe(0);
  });
});
