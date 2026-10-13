/** @vitest-environment jsdom */

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ComposerModelControlsReveal } from "@/components/chat/ComposerModelControlsReveal";
import { finishSidebarNavigation } from "@/lib/sidebar-navigation";

afterEach(() => {
  cleanup();
  finishSidebarNavigation();
});

describe("ComposerModelControlsReveal", () => {
  it("keeps all three controls hidden in place, then fades them in together", () => {
    const { rerender } = render(
      <ComposerModelControlsReveal ready={false}>
        <button>Model</button>
        <button>Effort</button>
        <button>Attach files</button>
      </ComposerModelControlsReveal>,
    );

    const controls = screen.getByText("Model").parentElement;
    expect(controls).toHaveAttribute("data-ready", "false");
    expect(controls).toHaveAttribute("data-visible", "false");
    expect(controls).toHaveAttribute("aria-hidden", "true");
    expect(controls).toHaveClass("invisible", "opacity-0", "transition-opacity");
    expect(screen.getByText("Effort")).toBeInTheDocument();
    expect(screen.getByText("Attach files")).toBeInTheDocument();

    rerender(
      <ComposerModelControlsReveal ready>
        <button>Model</button>
        <button>Effort</button>
        <button>Attach files</button>
      </ComposerModelControlsReveal>,
    );

    expect(controls).toHaveAttribute("data-ready", "true");
    expect(controls).toHaveAttribute("data-visible", "true");
    expect(controls).toHaveAttribute("aria-hidden", "false");
    expect(controls).toHaveClass("visible", "opacity-100", "transition-opacity");
  });

  it("gives way on a narrow row, so the trigger's label truncates instead of the row cutting it off", () => {
    render(
      <ComposerModelControlsReveal ready>
        <button>Model</button>
      </ComposerModelControlsReveal>,
    );
    const controls = screen.getByText("Model").parentElement;
    // flex-1 grows and shrinks from a zero basis: the wrapper is the room
    // the row leaves, never wider.
    expect(controls).toHaveClass("min-w-0", "flex-1");
    expect(controls).not.toHaveClass("shrink-0");
  });

  it("is the room the picker's trigger measures (B63): a size container on its inline axis", () => {
    render(
      <ComposerModelControlsReveal ready>
        <button>Model</button>
      </ComposerModelControlsReveal>,
    );
    const controls = screen.getByText("Model").parentElement;
    expect(controls).toHaveClass("[container-type:inline-size]", "[container-name:model-picker-room]");
  });

  it("keeps visible controls in place without a fade during a chat hand-off", () => {
    document.documentElement.dataset.sidebarChatControlsPreserved = "true";

    render(
      <ComposerModelControlsReveal ready={false}>
        <button>Previous model</button>
      </ComposerModelControlsReveal>,
    );

    const controls = screen.getByText("Previous model").parentElement;
    expect(controls).toHaveAttribute("data-ready", "false");
    expect(controls).toHaveAttribute("data-visible", "true");
    expect(controls).toHaveAttribute("data-preserving-handoff", "true");
    expect(controls).toHaveAttribute("inert");
    expect(controls).toHaveClass("visible", "opacity-100", "transition-none");
    expect(controls).not.toHaveClass("transition-opacity");
  });
});
