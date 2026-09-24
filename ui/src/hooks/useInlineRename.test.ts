/** @vitest-environment jsdom */

import type React from "react";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useInlineRename } from "./useInlineRename";

// #754: the sidebar's rename box saved on blur whatever it held. Opening it and
// clicking away sent the shown title back as a rename, and the gateway stamped
// that generated title as the operator's own, which no later title can replace.
describe("useInlineRename", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function openRename(current: string) {
    const onCommit = vi.fn();
    const hook = renderHook(() => useInlineRename<string>(onCommit));
    act(() => hook.result.current.begin("chat-1", current));
    // Past the menu-close settling window, as a person clicking away would be.
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    return { onCommit, hook };
  }

  it("saves nothing when the box is opened and clicked away from without a change (#754)", () => {
    const { onCommit, hook } = openRename("Balcony garden guide");

    act(() => hook.result.current.onBlur());

    expect(onCommit).not.toHaveBeenCalled();
    expect(hook.result.current.editingKey).toBeNull();
  });

  it("saves nothing when Enter confirms the title as it was, spaces aside (#754)", () => {
    const { onCommit, hook } = openRename("Balcony garden guide");

    act(() => hook.result.current.setValue("  Balcony garden guide "));
    act(() => hook.result.current.onKeyDown({ key: "Enter" } as React.KeyboardEvent));

    expect(onCommit).not.toHaveBeenCalled();
    expect(hook.result.current.editingKey).toBeNull();
  });

  it("still saves a changed title when the box is clicked away from", () => {
    const { onCommit, hook } = openRename("Balcony garden guide");

    act(() => hook.result.current.setValue("Tomatoes on the balcony"));
    act(() => hook.result.current.onBlur());

    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith("chat-1", "Tomatoes on the balcony");
  });
});
