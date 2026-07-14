/** @vitest-environment jsdom */

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ComposerModelControlsReveal } from "@/components/chat/ComposerModelControlsReveal";

afterEach(cleanup);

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
    expect(controls).toHaveAttribute("aria-hidden", "false");
    expect(controls).toHaveClass("visible", "opacity-100", "transition-opacity");
  });
});
