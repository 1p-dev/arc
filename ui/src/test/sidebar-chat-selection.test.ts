/** @vitest-environment jsdom */

import { act, renderHook } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  SELECTION_LONG_PRESS_MS,
  startsSelectionByClick,
  useChatSelectionGestures,
} from "@/components/sidebar/recent-chats/useChatSelectionGestures";
import {
  nextSidebarChatSelection,
  retainAvailableSidebarChatSelection,
  sidebarChatRange,
} from "@/lib/sidebar-chat-selection";

const order = ["one", "two", "three", "four"];
const chatKeys = ["A", "B", "C", "D", "E"];

function useSelectionScopeHarness(scopeIdentity: string, startInSelection = true, keys = order) {
  const [selectedKeys, setSelectedKeys] = useState(new Set(startInSelection ? [keys[0]] : []));
  const [selectionMode, setSelectionMode] = useState(startInSelection);
  const [draggedChatKeys, setDraggedChatKeys] = useState(["one"]);
  const [deleteSelectionOpen, setDeleteSelectionOpen] = useState(true);
  const gestures = useChatSelectionGestures({
    displayedSessions: keys.map((key) => ({ key, agentId: "main" })) as never,
    displayedSessionsByKey: new Map(keys.map((key) => [key, { key, agentId: "main" }])) as never,
    activeKeyLookup: new Set(),
    availableSessionKeys: new Set(keys),
    scopeIdentity,
    selectionMode,
    selectionBusyAction: null,
    setSelectedKeys,
    setSelectionMode,
    setDraggedChatKeys,
    setDeleteSelectionOpen,
  });
  return {
    ...gestures,
    selectedKeys,
    selectionMode,
    draggedChatKeys,
    deleteSelectionOpen,
  };
}

/** One click in selection mode, as the list hands it to `nextSidebarChatSelection`. */
function click(
  selectedKeys: Set<string>,
  sessionKey: string,
  anchorKey: string | null,
  shiftKey = false,
) {
  return nextSidebarChatSelection({
    selectedKeys,
    selectionOrder: chatKeys,
    sessionKey,
    anchorKey,
    shiftKey,
  });
}

describe("nextSidebarChatSelection", () => {
  it("a click toggles one row and leaves the rest of the selection alone", () => {
    expect([...click(new Set(["A", "C"]), "C", "A")]).toEqual(["A"]);
    expect([...click(new Set(["A"]), "D", "A")]).toEqual(["A", "D"]);
  });

  it("a Shift-click adds the range from the anchor and keeps every chat already chosen (Frank, 17 Nov)", () => {
    // A and B picked one by one, so the anchor is B; Shift-click E.
    expect([...click(new Set(["A", "B"]), "E", "B", true)].sort()).toEqual(["A", "B", "C", "D", "E"]);
    // A pick outside the range survives too.
    expect([...click(new Set(["A", "E"]), "C", "B", true)].sort()).toEqual(["A", "B", "C", "E"]);
  });

  it("a range runs up the list as well as down it, and Ctrl or Cmd with Shift is the same", () => {
    expect([...click(new Set(["E"]), "B", "D", true)].sort()).toEqual(["B", "C", "D", "E"]);
  });

  it("Shift-clicking again from the same anchor adjusts only that range and keeps the earlier picks", () => {
    const first = click(new Set(["A", "B"]), "E", "B", true);
    expect([...first].sort()).toEqual(["A", "B", "C", "D", "E"]);

    // The anchor is still B: a shorter range drops C..E's far end, not A.
    const shorter = click(first, "C", "B", true);
    expect([...shorter].sort()).toEqual(["A", "B", "C"]);

    // And across the anchor the other way, with the earlier picks still there.
    const across = click(shorter, "A", "B", true);
    expect([...across].sort()).toEqual(["A", "B"]);
    expect([...click(across, "D", "B", true)].sort()).toEqual(["A", "B", "C", "D"]);
  });

  it("a pick made between two Shift-clicks becomes part of what the next range keeps", () => {
    const ranged = click(new Set(["A", "B"]), "D", "B", true);
    // Ctrl-click A off: the anchor moves to A and the old range is forgotten.
    const toggled = click(ranged, "A", "B");
    expect([...toggled].sort()).toEqual(["B", "C", "D"]);
    expect([...click(toggled, "B", "A", true)].sort()).toEqual(["A", "B", "C", "D"]);
  });

  it("a Shift-click with no usable anchor is an ordinary toggle", () => {
    expect([...click(new Set(["A"]), "D", null, true)]).toEqual(["A", "D"]);
    expect([...click(new Set(["A"]), "D", "gone", true)]).toEqual(["A", "D"]);
    expect([...click(new Set(["A", "D"]), "D", null, true)]).toEqual(["A"]);
  });
});

describe("sidebarChatRange", () => {
  it("lists the rows between the anchor and the target, ends included, in display order", () => {
    expect(sidebarChatRange(chatKeys, "B", "D")).toEqual(["B", "C", "D"]);
    expect(sidebarChatRange(chatKeys, "D", "B")).toEqual(["B", "C", "D"]);
    expect(sidebarChatRange(chatKeys, "C", "C")).toEqual(["C"]);
  });

  it("is null when there is no anchor or an end is not in the order", () => {
    expect(sidebarChatRange(chatKeys, null, "B")).toBeNull();
    expect(sidebarChatRange(chatKeys, "gone", "B")).toBeNull();
    expect(sidebarChatRange(chatKeys, "B", "gone")).toBeNull();
  });
});

describe("retainAvailableSidebarChatSelection", () => {
  it("retains chats that are still loaded even when their rows become hidden", () => {
    const selectedKeys = new Set(["folder-chat"]);

    expect(retainAvailableSidebarChatSelection({
      selectedKeys,
      availableKeys: new Set(["folder-chat", "visible-chat"]),
      activeKeys: new Set(),
    })).toBe(selectedKeys);
  });

  it("drops chats that leave the scope or become active", () => {
    expect([...retainAvailableSidebarChatSelection({
      selectedKeys: new Set(["kept", "removed", "RUNNING"]),
      availableKeys: new Set(["kept", "RUNNING"]),
      activeKeys: new Set(["running"]),
    })]).toEqual(["kept"]);
  });
});

describe("sidebar selection scope", () => {
  it("clears active selection and drag state synchronously before the new scope can mutate", () => {
    const { result, rerender } = renderHook(
      ({ scopeIdentity }) => useSelectionScopeHarness(scopeIdentity),
      { initialProps: { scopeIdentity: "project:project-a::organised::all-agents::all" } },
    );

    act(() => {
      result.current.beginSelectionDrag({
        pointerType: "mouse",
        button: 0,
        shiftKey: false,
        ctrlKey: false,
        metaKey: false,
        preventDefault() {},
      } as never, "two", false);
    });
    expect([...result.current.selectedKeys]).toEqual(["one", "two"]);

    rerender({ scopeIdentity: "all-projects::organised::all-agents::all" });
    expect(result.current.selectionMode).toBe(false);
    expect(result.current.selectedKeys.size).toBe(0);
    expect(result.current.draggedChatKeys).toEqual([]);
    expect(result.current.deleteSelectionOpen).toBe(false);

    act(() => {
      result.current.continueSelectionDrag({
        pointerType: "mouse",
        buttons: 1,
        preventDefault() {},
      } as never, "two");
    });
    expect(result.current.selectedKeys.size).toBe(0);
  });
});

/** A click as a row hands it to `clickSelection`. */
function rowClick(modifiers: { shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean } = {}) {
  return { shiftKey: false, ctrlKey: false, metaKey: false, ...modifiers } as never;
}

describe("clicks in selection mode, through the list's gestures", () => {
  function setup() {
    return renderHook(() => useSelectionScopeHarness("scope", false, chatKeys));
  }
  const picked = (result: { current: { selectedKeys: Set<string> } }) => [...result.current.selectedKeys].sort();

  it("Ctrl-click A and B, then Shift-click E: A, B, C, D and E are all selected", () => {
    const { result } = setup();

    act(() => result.current.clickSelection(rowClick({ ctrlKey: true }), "A"));
    act(() => result.current.clickSelection(rowClick({ ctrlKey: true }), "B"));
    act(() => result.current.clickSelection(rowClick({ shiftKey: true }), "E"));

    expect(picked(result)).toEqual(["A", "B", "C", "D", "E"]);
    // The anchor stays on B, where the range started.
    expect(result.current.selectionAnchorRef.current).toBe("B");
  });

  it("Shift-clicking again from the same anchor adjusts only that range", () => {
    const { result } = setup();
    act(() => result.current.clickSelection(rowClick({ metaKey: true }), "A"));
    act(() => result.current.clickSelection(rowClick({ metaKey: true }), "B"));
    act(() => result.current.clickSelection(rowClick({ shiftKey: true }), "E"));

    act(() => result.current.clickSelection(rowClick({ shiftKey: true }), "C"));
    expect(picked(result)).toEqual(["A", "B", "C"]);
    expect(result.current.selectionAnchorRef.current).toBe("B");
  });

  it("a click toggles only that chat and moves the anchor; Ctrl or Cmd does the same", () => {
    const { result } = setup();
    act(() => result.current.clickSelection(rowClick(), "A"));
    act(() => result.current.clickSelection(rowClick(), "C"));
    expect(picked(result)).toEqual(["A", "C"]);
    expect(result.current.selectionAnchorRef.current).toBe("C");

    act(() => result.current.clickSelection(rowClick({ ctrlKey: true }), "A"));
    expect(picked(result)).toEqual(["C"]);
    expect(result.current.selectionAnchorRef.current).toBe("A");

    // The next range starts from the chat last toggled, not from the old range.
    act(() => result.current.clickSelection(rowClick({ shiftKey: true }), "B"));
    expect(picked(result)).toEqual(["A", "B", "C"]);
  });

  it("a Shift-click with no anchor toggles the chat and makes it the anchor", () => {
    const { result } = setup();
    act(() => result.current.clickSelection(rowClick({ shiftKey: true }), "C"));
    expect(picked(result)).toEqual(["C"]);
    expect(result.current.selectionAnchorRef.current).toBe("C");
  });
});

/** A pointer event as the row hands it to the gestures. */
function press(over: Record<string, unknown> = {}) {
  return {
    pointerType: "touch",
    button: 0,
    clientX: 40,
    clientY: 100,
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    preventDefault: vi.fn(),
    ...over,
  } as never as Parameters<ReturnType<typeof useChatSelectionGestures>["beginSelectionLongPress"]>[0] & { preventDefault: ReturnType<typeof vi.fn> };
}

describe("the ways into selection mode (private-repo/1p/plans/ui-shell/ B40)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("Ctrl or Cmd with a plain left click starts selection; a bare click or another button does not", () => {
    expect(startsSelectionByClick({ button: 0, ctrlKey: true, metaKey: false })).toBe(true);
    expect(startsSelectionByClick({ button: 0, ctrlKey: false, metaKey: true })).toBe(true);
    expect(startsSelectionByClick({ button: 0, ctrlKey: false, metaKey: false })).toBe(false);
    expect(startsSelectionByClick({ button: 1, ctrlKey: true, metaKey: false })).toBe(false);
    expect(startsSelectionByClick({ button: 2, ctrlKey: false, metaKey: true })).toBe(false);
  });

  it("a touch held still for the long press starts selection once, and the click that ends it is swallowed", () => {
    const { result } = renderHook(() => useSelectionScopeHarness("scope", false));
    const onLongPress = vi.fn();
    const event = press();

    act(() => result.current.beginSelectionLongPress(event, "two", onLongPress));
    // Radix's own 700 ms context-menu press stands down for a prevented event.
    expect(event.preventDefault).toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(SELECTION_LONG_PRESS_MS - 1));
    expect(onLongPress).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(onLongPress).toHaveBeenCalledOnce();

    expect(result.current.takeLongPressClick("two")).toBe(true);
    expect(result.current.takeLongPressClick("two")).toBe(false);
  });

  it("a press that lifts early, or moves like a scroll, is not a long press", () => {
    const { result } = renderHook(() => useSelectionScopeHarness("scope", false));
    const onLongPress = vi.fn();

    act(() => result.current.beginSelectionLongPress(press(), "two", onLongPress));
    act(() => { window.dispatchEvent(new Event("pointerup")); });
    act(() => vi.advanceTimersByTime(SELECTION_LONG_PRESS_MS * 2));
    expect(onLongPress).not.toHaveBeenCalled();

    act(() => result.current.beginSelectionLongPress(press(), "two", onLongPress));
    act(() => result.current.moveSelectionLongPress(press({ clientY: 130 })));
    act(() => vi.advanceTimersByTime(SELECTION_LONG_PRESS_MS * 2));
    expect(onLongPress).not.toHaveBeenCalled();
    expect(result.current.takeLongPressClick("two")).toBe(false);
  });

  it("a mouse press, or any press already in selection mode, leaves the long press alone", () => {
    const outside = renderHook(() => useSelectionScopeHarness("scope", false));
    const onLongPress = vi.fn();
    const mouse = press({ pointerType: "mouse" });
    act(() => outside.result.current.beginSelectionLongPress(mouse, "two", onLongPress));
    act(() => vi.advanceTimersByTime(SELECTION_LONG_PRESS_MS * 2));
    expect(onLongPress).not.toHaveBeenCalled();
    expect(mouse.preventDefault).not.toHaveBeenCalled();

    const inside = renderHook(() => useSelectionScopeHarness("scope", true));
    const touch = press();
    act(() => inside.result.current.beginSelectionLongPress(touch, "two", onLongPress));
    act(() => vi.advanceTimersByTime(SELECTION_LONG_PRESS_MS * 2));
    expect(onLongPress).not.toHaveBeenCalled();
    // In selection mode Radix keeps its own long press, which opens the menu.
    expect(touch.preventDefault).not.toHaveBeenCalled();
  });

  it("the contextmenu a touch long press raises starts selection at once instead of opening the menu", () => {
    const { result } = renderHook(() => useSelectionScopeHarness("scope", false));
    const onLongPress = vi.fn();
    act(() => result.current.beginSelectionLongPress(press(), "two", onLongPress));

    const contextMenu = { preventDefault: vi.fn() } as never as Parameters<ReturnType<typeof useChatSelectionGestures>["takeLongPressContextMenu"]>[0] & { preventDefault: ReturnType<typeof vi.fn> };
    let taken = false;
    act(() => { taken = result.current.takeLongPressContextMenu(contextMenu, "two"); });
    expect(taken).toBe(true);
    expect(contextMenu.preventDefault).toHaveBeenCalled();
    expect(onLongPress).toHaveBeenCalledOnce();
    act(() => vi.advanceTimersByTime(SELECTION_LONG_PRESS_MS * 2));
    expect(onLongPress).toHaveBeenCalledOnce();

    // A right-click with no press under way is the row's menu, untouched.
    const mouseMenu = { preventDefault: vi.fn() } as never as typeof contextMenu;
    act(() => result.current.beginSelectionLongPress(press({ pointerType: "mouse" }), "three", onLongPress));
    expect(result.current.takeLongPressContextMenu(mouseMenu, "three")).toBe(false);
    expect(mouseMenu.preventDefault).not.toHaveBeenCalled();
  });
});
