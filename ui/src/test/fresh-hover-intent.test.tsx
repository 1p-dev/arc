/** @vitest-environment jsdom */

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ComposerActionTooltip } from "@/components/chat/ComposerActionTooltip";
import { FreshHoverIntentBoundary } from "@/components/ui/fresh-hover-intent-boundary";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";

beforeEach(() => {
  vi.stubGlobal("PointerEvent", MouseEvent);
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
});

afterEach(() => {
  vi.useRealTimers();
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

  it("applies the same contextual delay to recorder tooltips", () => {
    vi.useFakeTimers();
    render(
      <FreshHoverIntentBoundary hoverDelayMs={500}>
        <ComposerActionTooltip
          icon={<span aria-hidden="true">V</span>}
          title="Recorder help"
          description="Delayed recorder explanation."
        >
          <button type="button">Recorder action</button>
        </ComposerActionTooltip>
      </FreshHoverIntentBoundary>,
    );

    const button = screen.getByRole("button", { name: "Recorder action" });
    fireEvent.pointerMove(button, { clientX: 100, clientY: 40, pointerType: "mouse" });
    fireEvent.pointerMove(button, { clientX: 104, clientY: 40, pointerType: "mouse" });

    act(() => {
      vi.advanceTimersByTime(499);
    });
    expect(screen.queryByText("Delayed recorder explanation.")).not.toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.getAllByText("Delayed recorder explanation.").length).toBeGreaterThan(0);
  });

  it("still opens recorder help immediately from keyboard focus", async () => {
    render(
      <FreshHoverIntentBoundary hoverDelayMs={500}>
        <ComposerActionTooltip
          icon={<span aria-hidden="true">V</span>}
          title="Recorder focus help"
          description="Keyboard-accessible recorder explanation."
        >
          <button type="button">Recorder focus action</button>
        </ComposerActionTooltip>
      </FreshHoverIntentBoundary>,
    );

    fireEvent.focus(screen.getByRole("button", { name: "Recorder focus action" }));
    await waitFor(() => {
      expect(screen.getAllByText("Keyboard-accessible recorder explanation.").length)
        .toBeGreaterThan(0);
    });
  });

  it("allows only one recorder help surface to remain open", async () => {
    render(
      <FreshHoverIntentBoundary hoverDelayMs={500}>
        <TooltipProvider delayDuration={500}>
          <Tooltip defaultOpen>
            <TooltipTrigger asChild>
              <button type="button">Cancel help</button>
            </TooltipTrigger>
            <TooltipContent>Cancel recorder explanation.</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <button type="button">Voice options help</button>
            </TooltipTrigger>
            <TooltipContent>Voice options explanation.</TooltipContent>
          </Tooltip>
        </TooltipProvider>
      </FreshHoverIntentBoundary>,
    );

    expect(screen.getAllByText("Cancel recorder explanation.").length).toBeGreaterThan(0);

    fireEvent.focus(screen.getByRole("button", { name: "Voice options help" }));
    await waitFor(() => {
      expect(screen.getAllByText("Voice options explanation.").length).toBeGreaterThan(0);
      expect(screen.queryByText("Cancel recorder explanation.")).not.toBeInTheDocument();
    });

    fireEvent.focus(screen.getByRole("button", { name: "Cancel help" }));
    await waitFor(() => {
      expect(screen.queryByText("Voice options explanation.")).not.toBeInTheDocument();
      expect(screen.getAllByText("Cancel recorder explanation.").length).toBeGreaterThan(0);
    });
  });
});
