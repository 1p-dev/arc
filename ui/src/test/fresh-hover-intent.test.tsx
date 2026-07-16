/** @vitest-environment jsdom */

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AutoSubmitControl } from "@/components/chat/AutoSubmitControl";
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

  it("delays the recorder panel after fresh pointer movement", () => {
    vi.useFakeTimers();
    render(
      <FreshHoverIntentBoundary hoverDelayMs={500}>
        <AutoSubmitControl
          enabled={false}
          sensitivity="balanced"
          onEnabledChange={vi.fn()}
          onSensitivityChange={vi.fn()}
        />
      </FreshHoverIntentBoundary>,
    );

    const auto = screen.getByRole("button", { name: "Send after pause" });
    fireEvent.pointerEnter(auto, { clientX: 200, clientY: 60, pointerType: "mouse" });
    fireEvent.pointerMove(auto, { clientX: 200, clientY: 60, pointerType: "mouse" });
    expect(screen.queryByRole("group", { name: "Pause before sending" }))
      .not.toBeInTheDocument();

    fireEvent.pointerMove(auto, { clientX: 204, clientY: 60, pointerType: "mouse" });
    act(() => {
      vi.advanceTimersByTime(499);
    });
    expect(screen.queryByRole("group", { name: "Pause before sending" }))
      .not.toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.getByRole("group", { name: "Pause before sending" }))
      .toBeInTheDocument();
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
        <AutoSubmitControl
          enabled={false}
          sensitivity="balanced"
          onEnabledChange={vi.fn()}
          onSensitivityChange={vi.fn()}
        />
      </FreshHoverIntentBoundary>,
    );

    fireEvent.focus(screen.getByRole("button", { name: "Send after pause" }));
    await waitFor(() => {
      expect(screen.getByRole("group", { name: "Pause before sending" }))
        .toBeInTheDocument();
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
          <AutoSubmitControl
            enabled={false}
            sensitivity="balanced"
            onEnabledChange={vi.fn()}
            onSensitivityChange={vi.fn()}
          />
        </TooltipProvider>
      </FreshHoverIntentBoundary>,
    );

    expect(screen.getAllByText("Cancel recorder explanation.").length).toBeGreaterThan(0);

    fireEvent.focus(screen.getByRole("button", { name: "Send after pause" }));
    await waitFor(() => {
      expect(screen.getByRole("group", { name: "Pause before sending" }))
        .toBeInTheDocument();
      expect(screen.queryByText("Cancel recorder explanation.")).not.toBeInTheDocument();
    });

    fireEvent.focus(screen.getByRole("button", { name: "Cancel help" }));
    await waitFor(() => {
      expect(screen.queryByRole("group", { name: "Pause before sending" }))
        .not.toBeInTheDocument();
      expect(screen.getAllByText("Cancel recorder explanation.").length).toBeGreaterThan(0);
    });
  });
});
