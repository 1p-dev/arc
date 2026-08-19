/** @vitest-environment jsdom */

import { act, renderHook } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it } from "vitest";

import { useChatSelectionGestures } from "@/components/sidebar/recent-chats/useChatSelectionGestures";
import {
  nextSidebarChatSelection,
  retainAvailableSidebarChatSelection,
} from "@/lib/sidebar-chat-selection";

const order = ["one", "two", "three", "four"];
const selectionRows = order.map((key) => ({ key, agentId: "main" })) as never;

function useSelectionScopeHarness(scopeIdentity: string) {
  const [selectedKeys, setSelectedKeys] = useState(new Set(["one"]));
  const [selectionMode, setSelectionMode] = useState(true);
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
