/** @vitest-environment jsdom */

import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useDelayedTrue } from "./useDelayedTrue";

describe("useDelayedTrue", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("stays false while value is true for less than the delay", () => {
    const { result, rerender } = renderHook(({ value }) => useDelayedTrue(value, 200), {
      initialProps: { value: true },
    });
    expect(result.current).toBe(false);

    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(result.current).toBe(false);

    // Resolves before the delay elapses -- the skeleton should never have shown.
    rerender({ value: false });
    expect(result.current).toBe(false);
  });

  it("flips true once value has held true for the full delay", () => {
    const { result } = renderHook(({ value }) => useDelayedTrue(value, 200), {
      initialProps: { value: true },
    });

    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(result.current).toBe(true);
  });

  it("flips back to false the instant value goes false, even after the delay fired", () => {
    const { result, rerender } = renderHook(({ value }) => useDelayedTrue(value, 200), {
      initialProps: { value: true },
    });

    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(result.current).toBe(true);

    rerender({ value: false });
    expect(result.current).toBe(false);
  });
});
