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
} from "@/lib/sidebar-chat-selection";

const order = ["one", "two", "three", "four"];
const selectionRows = order.map((key) => ({ key, agentId: "main" })) as never;

function useSelectionScopeHarness(scopeIdentity: string, startInSelection = true) {
  const [selectedKeys, setSelectedKeys] = useState(new Set(startInSelection ? ["one"] : []));
  const [selectionMode, setSelectionMode] = useState(startInSelection);
  const [draggedChatKeys, setDraggedChatKeys] = useState(["one"]);
  const [deleteSelectionOpen, setDeleteSelectionOpen] = useState(true);
  const gestures = useChatSelectionGestures({
    displayedSessions: selectionRows,
    displayedSessionsByKey: new Map(order.map((key) => [key, { key, agentId: "main" }])) as never,
    activeKeyLookup: new Set(),
    availableSessionKeys: new Set(order),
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

describe("nextSidebarChatSelection", () => {
  it("toggles one row without affecting the rest of the selection", () => {
    expect([...nextSidebarChatSelection({
      selectedKeys: new Set(["one", "three"]),
      selectionOrder: order,
      sessionKey: "three",
      anchorKey: "one",
      shiftKey: false,
      additive: false,
    })]).toEqual(["one"]);
  });

  it("replaces the selection with a contiguous shift range", () => {
    expect([...nextSidebarChatSelection({
      selectedKeys: new Set(["four"]),
      selectionOrder: order,
      sessionKey: "three",
      anchorKey: "one",
      shiftKey: true,
      additive: false,
    })]).toEqual(["one", "two", "three"]);
  });

  it("adds a contiguous range for Ctrl/Cmd plus Shift", () => {
    expect([...nextSidebarChatSelection({
      selectedKeys: new Set(["four"]),
      selectionOrder: order,
      sessionKey: "three",
      anchorKey: "one",
      shiftKey: true,
      additive: true,
    })]).toEqual(["four", "one", "two", "three"]);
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
