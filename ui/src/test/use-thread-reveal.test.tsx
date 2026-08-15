/** @vitest-environment jsdom */

import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useThreadReveal } from "@/components/assistant-ui/thread/useThreadReveal";

type Props = Parameters<typeof useThreadReveal>[0];

/** Minimal viewport double: scrollHeight is what the settle loop watches,
 *  scrollTop is what the bottom pin writes. */
function fakeViewport(scrollHeight: number) {
  return { scrollTop: 0, scrollHeight } as unknown as HTMLElement;
}

function renderReveal(overrides: Partial<Props> = {}) {
  const viewport = fakeViewport(1000);
  const props: Props = {
    messageCount: 5,
    suppressAutoScroll: false,
    seededFromRevisitCache: false,
    viewportRef: { current: viewport },
    ...overrides,
  };
  const view = renderHook((p: Props) => useThreadReveal(p), { initialProps: props });
  return { ...view, viewport: props.viewportRef.current, props };
}

const frame = () => act(() => vi.advanceTimersByTime(16));

describe("useThreadReveal", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("stays hidden while the thread is empty", () => {
    const { result } = renderReveal({ messageCount: 0 });
    frame();
    frame();
    expect(result.current).toBe(false);
  });

  it("reveals a revisit-cache seed immediately, pinned to the bottom, no frames needed", () => {
    // No frame() calls: the fast path must not depend on the rAF loop. If the
    // seeded branch regresses into the settle heuristic, this stays false.
    const { result, viewport } = renderReveal({ seededFromRevisitCache: true });
    expect(result.current).toBe(true);
    expect(viewport!.scrollTop).toBe(viewport!.scrollHeight);
  });

  it("reveals immediately for a scroll target without force-pinning", () => {
    const { result, viewport } = renderReveal({ suppressAutoScroll: true });
    expect(result.current).toBe(true);
    expect(viewport!.scrollTop).toBe(0);
  });

  it("waits for three stable-height frames on a fresh fetch, holding the bottom", () => {
    const { result, viewport } = renderReveal();
    expect(result.current).toBe(false);
    frame();
    frame();
    frame();
    expect(result.current).toBe(false);
    frame();
    expect(result.current).toBe(true);
    expect(viewport!.scrollTop).toBe(viewport!.scrollHeight);
  });

  it("restarts the stability count when content keeps growing, then reveals at the cap", () => {
    const { result, viewport } = renderReveal();
    for (let i = 0; i < 20; i += 1) {
      (viewport as { scrollHeight: number }).scrollHeight += 50;
      frame();
    }
    expect(result.current).toBe(false);
    // 450ms safety cap: a never-quiet thread still shows promptly.
    for (let i = 0; i < 10; i += 1) {
      (viewport as { scrollHeight: number }).scrollHeight += 50;
      frame();
    }
    expect(result.current).toBe(true);
  });
});
