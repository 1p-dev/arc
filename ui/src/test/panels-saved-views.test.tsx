/** @vitest-environment jsdom */
import { act, render, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// private-repo/1p/plans/panels/ phase 2: what a tab shows is saved as small patches, sent
// together, and a file tab's reading position comes back after a reload or the
// flap's collapse.

const gateway = vi.hoisted(() => ({
  request: vi.fn(async (_method: string, _params: Record<string, unknown>) => ({ ok: true, payload: { state: { tabs: [], activeTabId: null, rev: 0 } } })),
  on: vi.fn(() => () => undefined),
}));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => gateway }));

import { usePanels } from "@/components/panels/usePanels";
import { resetPanelsStoreForTest } from "@/components/panels/panels-store";
import { ScrollMemory } from "@/components/panels/scroll-memory";

beforeEach(() => {
  vi.useFakeTimers();
  gateway.request.mockClear();
  resetPanelsStoreForTest();
});
afterEach(() => vi.useRealTimers());

function saveViewCalls() {
  return gateway.request.mock.calls.filter(([method]) => method === "panels.saveView").map(([, params]) => params);
}

describe("saving a tab's view", () => {
  it("sends one tab's patches within a moment as one", async () => {
    const { result } = renderHook(() => usePanels("agent:main:chat-1"));
    act(() => {
      result.current.saveView("t1", { folder: "docs" });
      result.current.saveView("t1", { selected: "docs/a.md" });
      result.current.saveView("t2", { scroll: 0.5 });
    });
    expect(saveViewCalls()).toHaveLength(0);
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(saveViewCalls()).toEqual([
      { sessionKey: "agent:main:chat-1", tabId: "t1", view: { folder: "docs", selected: "docs/a.md" } },
      { sessionKey: "agent:main:chat-1", tabId: "t2", view: { scroll: 0.5 } },
    ]);
  });

  it("sends what is still waiting when the chat goes, so a collapse loses nothing", () => {
    const { result, unmount } = renderHook(() => usePanels("agent:main:chat-1"));
    act(() => result.current.saveView("t1", { scroll: 0.25 }));
    unmount();
    expect(saveViewCalls()).toEqual([{ sessionKey: "agent:main:chat-1", tabId: "t1", view: { scroll: 0.25 } }]);
  });
});

describe("a file tab's reading position", () => {
  function page(range: number) {
    return (el: HTMLDivElement | null) => {
      if (!el) return;
      Object.defineProperty(el, "scrollHeight", { configurable: true, value: 1000 + range });
      Object.defineProperty(el, "clientHeight", { configurable: true, value: 1000 });
    };
  }

  it("is saved as a fraction of the page, from the scroller with the most to scroll", async () => {
    const onSave = vi.fn();
    const view = render(
      <ScrollMemory saved={undefined} onSave={onSave}>
        <div ref={page(2000)} data-testid="page" style={{ overflowY: "auto" }} />
      </ScrollMemory>,
    );
    const el = view.getByTestId("page");
    el.scrollTop = 500;
    el.dispatchEvent(new Event("scroll"));
    await act(async () => vi.advanceTimersByTimeAsync(400));
    expect(onSave).toHaveBeenCalledWith(0.25);
  });

  it("comes back once the page is tall enough to hold it", async () => {
    const view = render(
      <ScrollMemory saved={0.5} onSave={vi.fn()}>
        <div ref={page(2000)} data-testid="page" style={{ overflowY: "auto" }} />
      </ScrollMemory>,
    );
    await act(async () => vi.advanceTimersByTimeAsync(200));
    expect(view.getByTestId("page").scrollTop).toBe(1000);
  });
});
