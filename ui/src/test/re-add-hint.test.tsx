import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const toast = vi.fn();
vi.mock("@/components/ui/sonner", () => ({ toast: (...args: unknown[]) => toast(...args) }));

const facts = vi.fn();
vi.mock("@/mobile/frame-height", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/mobile/frame-height")>();
  return { ...actual, readFrameFacts: () => facts() };
});

import { RE_ADD_HINT_STORAGE_KEY, useReAddHint } from "@/mobile/useReAddHint";

/**
 * An iPhone app added under the old status-bar style asks once to be added again, and only such a copy asks
 * (src/mobile/useReAddHint.ts). The copy is told by the page being drawn under the clock.
 */
const UNDER_THE_CLOCK = { iosApp: true, innerWidth: 430, innerHeight: 932, dvh: 932, topRoom: 59, screenWidth: 430, screenHeight: 932 };
const BELOW_THE_CLOCK = { ...UNDER_THE_CLOCK, innerHeight: 873, dvh: 873, topRoom: 0 };
const HINT = "Re-add Player One to your Home Screen to get the latest look";

describe("the hint to add the app again", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    window.localStorage.clear();
    toast.mockClear();
  });
  afterEach(() => vi.useRealTimers());

  it("shows once the app has settled, in a copy drawn under the clock, until it is dismissed", () => {
    facts.mockReturnValue(UNDER_THE_CLOCK);
    renderHook(() => useReAddHint());
    expect(toast).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1500);
    expect(toast).toHaveBeenCalledTimes(1);
    const [title, options] = toast.mock.calls[0] as [string, { duration: number; onDismiss: () => void; action: { onClick: () => void } }];
    expect(title).toBe(HINT);
    expect(options.duration).toBe(Number.POSITIVE_INFINITY);

    options.onDismiss();
    expect(window.localStorage.getItem(RE_ADD_HINT_STORAGE_KEY)).toBe("dismissed");
  });

  it("is kept dismissed by its OK too", () => {
    facts.mockReturnValue(UNDER_THE_CLOCK);
    renderHook(() => useReAddHint());
    vi.advanceTimersByTime(1500);
    const options = toast.mock.calls[0][1] as { action: { onClick: () => void } };
    options.action.onClick();
    expect(window.localStorage.getItem(RE_ADD_HINT_STORAGE_KEY)).toBe("dismissed");
  });

  it("never shows again on a device that dismissed it", () => {
    window.localStorage.setItem(RE_ADD_HINT_STORAGE_KEY, "dismissed");
    facts.mockReturnValue(UNDER_THE_CLOCK);
    renderHook(() => useReAddHint());
    vi.advanceTimersByTime(5000);
    expect(toast).not.toHaveBeenCalled();
  });

  it("never shows in a copy added under default, below the clock's band", () => {
    facts.mockReturnValue(BELOW_THE_CLOCK);
    renderHook(() => useReAddHint());
    vi.advanceTimersByTime(5000);
    expect(toast).not.toHaveBeenCalled();
  });

  it("never shows outside an iPhone's Home Screen app", () => {
    facts.mockReturnValue({ ...UNDER_THE_CLOCK, iosApp: false });
    renderHook(() => useReAddHint());
    vi.advanceTimersByTime(5000);
    expect(toast).not.toHaveBeenCalled();
  });
});
