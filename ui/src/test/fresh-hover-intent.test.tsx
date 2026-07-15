/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AutoSubmitControl } from "@/components/chat/AutoSubmitControl";
import { FreshHoverIntentBoundary } from "@/components/ui/fresh-hover-intent-boundary";

beforeEach(() => {
  vi.stubGlobal("PointerEvent", MouseEvent);
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("FreshHoverIntentBoundary", () => {
  it("blocks inherited hover handlers until the pointer genuinely moves", () => {
    const onPointerMove = vi.fn();
    render(
      <FreshHoverIntentBoundary>
        <button type="button" onPointerMove={onPointerMove}>Recorder action</button>
      </FreshHoverIntentBoundary>,
    );

    const button = screen.getByRole("button", { name: "Recorder action" });
    fireEvent.pointerMove(button, { clientX: 120, clientY: 40, pointerType: "mouse" });
    fireEvent.pointerMove(button, { clientX: 121, clientY: 40, pointerType: "mouse" });
    expect(onPointerMove).not.toHaveBeenCalled();

    fireEvent.pointerMove(button, { clientX: 124, clientY: 40, pointerType: "mouse" });
    expect(onPointerMove).toHaveBeenCalledOnce();
  });

  it("does not open a newly mounted recorder panel under a stationary pointer", async () => {
    render(
      <FreshHoverIntentBoundary>
        <AutoSubmitControl
          enabled={false}
          sensitivity="balanced"
          onEnabledChange={vi.fn()}
          onSensitivityChange={vi.fn()}
        />
      </FreshHoverIntentBoundary>,
    );

    const auto = screen.getByRole("button", { name: "Auto send" });
    fireEvent.pointerEnter(auto, { clientX: 200, clientY: 60, pointerType: "mouse" });
    fireEvent.pointerMove(auto, { clientX: 200, clientY: 60, pointerType: "mouse" });
    expect(screen.queryByRole("group", { name: "Auto-send pause timing" }))
      .not.toBeInTheDocument();

    fireEvent.pointerMove(auto, { clientX: 204, clientY: 60, pointerType: "mouse" });
    await waitFor(() => {
      expect(screen.getByRole("group", { name: "Auto-send pause timing" }))
        .toBeInTheDocument();
    });
  });

  it("still opens recorder help immediately from keyboard focus", async () => {
    render(
      <FreshHoverIntentBoundary>
        <AutoSubmitControl
          enabled={false}
          sensitivity="balanced"
          onEnabledChange={vi.fn()}
          onSensitivityChange={vi.fn()}
        />
      </FreshHoverIntentBoundary>,
    );

    fireEvent.focus(screen.getByRole("button", { name: "Auto send" }));
    await waitFor(() => {
      expect(screen.getByRole("group", { name: "Auto-send pause timing" }))
        .toBeInTheDocument();
    });
  });
});
