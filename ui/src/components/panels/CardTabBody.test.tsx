/** @vitest-environment jsdom */
/**
 * A card redrawn in its tab (operator, 2026-11-07): the old card stays on screen while the new one loads and draws
 * unseen, the new one takes its place in the same commit once it has drawn, never a placeholder between, and the
 * tab keeps its scroll position. The chat's card mount is stood in for, so the test decides when a card has drawn.
 */
import { act, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

const drawn = vi.hoisted(() => new Map<string, () => void>());
vi.mock("@/components/ui-cards/chat/UiCardEntry", async () => {
  const { useLayoutEffect, useState } = await import("react");
  return {
    UiCardEntry: ({ result, onSettled }: { result: { uiId: string }; onSettled?: () => void }) => {
      const [ready, setReady] = useState(result.uiId === "ui_first");
      drawn.set(result.uiId, () => setReady(true));
      useLayoutEffect(() => {
        if (ready) onSettled?.();
      }, [ready, onSettled]);
      return ready ? <div data-card={result.uiId}>Card {result.uiId}</div> : <div data-placeholder={result.uiId} />;
    },
  };
});

import { CardTabBody } from "./CardTabBody";

describe("a card tab's body", () => {
  it("holds the old card until the new one has drawn, swaps them in one commit, and keeps the tab's scroll", () => {
    const { container, rerender } = render(<CardTabBody uiId="ui_first" callbacks={{}} />);
    const scroller = container.querySelector("[data-card-tab]") as HTMLElement;
    // A thin overlay bar that takes no room (the operator's principles, 25 Nov 2026), not the native one.
    expect(scroller.className).toMatch(/\bscrollbar-none\b/);
    scroller.scrollTop = 640;
    const writes: number[] = [];
    let value = 640;
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => value,
      set: (next: number) => {
        writes.push(next);
        value = next;
      },
    });

    rerender(<CardTabBody uiId="ui_second" callbacks={{}} />);
    // The old card is still the one seen; the new one draws unseen, taking no room and no focus.
    expect(screen.getByText("Card ui_first").closest("[data-card-incoming]")).toBeNull();
    const incoming = container.querySelector("[data-card-incoming]") as HTMLElement;
    expect(incoming).toHaveAttribute("aria-hidden", "true");
    expect(incoming.style.visibility).toBe("hidden");
    expect(incoming.style.position).toBe("absolute");
    expect(incoming.querySelector('[data-placeholder="ui_second"]')).not.toBeNull();
    expect(scroller).toHaveAttribute("data-card-tab", "ui_first");

    // Drawn: one commit later the new card is the one seen, the old one gone, the scroll where it was.
    act(() => drawn.get("ui_second")?.());
    expect(screen.queryByText("Card ui_first")).toBeNull();
    expect(screen.getByText("Card ui_second").closest("[data-card-incoming]")).toBeNull();
    expect(container.querySelector("[data-placeholder]")).toBeNull();
    expect(scroller).toHaveAttribute("data-card-tab", "ui_second");
    expect(writes).toEqual([640]);
  });
});
