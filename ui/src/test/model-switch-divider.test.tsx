import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ModelSwitchDivider } from "@/components/chat/ModelSwitchDivider";

describe("ModelSwitchDivider", () => {
  it("shows the provider account type between the model and effort", () => {
    const { container } = render(
      <ModelSwitchDivider
        provider="anthropic"
        modelId="claude-opus-4-8"
        credentialType="api-key"
        thinkingLevel="high"
      />,
    );

    expect(container.textContent).toBe(
      "Switched to claude-opus-4-8 · Anthropic API · High",
    );
    expect(container.firstElementChild?.getAttribute("title")).toBe(
      "anthropic/claude-opus-4-8 · Anthropic API · effort: High",
    );
  });

  it("only zoom-bounces squiggles when the entrance is marked as fresh", () => {
    const { container, rerender } = render(
      <ModelSwitchDivider modelId="model-a" />,
    );

    const animationStates = () => [...container.querySelectorAll("svg")]
      .map((squiggle) => squiggle.classList.contains("squiggle-zoom-in"));
    expect(animationStates()).toEqual([false, false]);

    rerender(<ModelSwitchDivider modelId="model-a" animateEntrance />);

    expect(animationStates()).toEqual([true, true]);
  });
});
