import { describe, expect, it } from "vitest";

import { nextSidebarChatSelection } from "@/lib/sidebar-chat-selection";

const order = ["one", "two", "three", "four"];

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
