import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ModelSwitchDivider } from "@/components/chat/ModelSwitchDivider";

describe("ModelSwitchDivider", () => {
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
