import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VIEWER_LOADER_DELAY_MS, ViewerLoading } from "@/components/workspace/viewers/ViewerLoading";

describe("ViewerLoading", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows nothing for a load shorter than the delay, so a fast file never blinks a loader", () => {
    const { unmount } = render(<ViewerLoading label="Loading image" />);
    act(() => {
      vi.advanceTimersByTime(VIEWER_LOADER_DELAY_MS - 1);
    });
    expect(screen.queryByRole("status", { name: "Loading image" })).toBeNull();
    unmount();
  });

  it("fades the loader in once the load has lasted the delay", () => {
    render(<ViewerLoading label="Loading image" />);
    act(() => {
      vi.advanceTimersByTime(VIEWER_LOADER_DELAY_MS);
    });
    const loader = screen.getByRole("status", { name: "Loading image" });
    expect(loader).toHaveClass("player-one-loader", "viewer-loader-reveal");
  });

  it("waits at 300ms", () => {
    expect(VIEWER_LOADER_DELAY_MS).toBe(300);
  });
});
