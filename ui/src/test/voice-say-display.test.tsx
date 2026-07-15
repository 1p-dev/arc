/** @vitest-environment jsdom */

import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { SmartText } from "@/components/assistant-ui/thread/smart-text";

describe("voice say-block display", () => {
  it("hides speech control tags while preserving the spoken words", () => {
    render(
      <SmartText text="[[e:say]][speed: 1.1] [whispers] We are ready [short pause], go ahead.[[/e:say]]" />,
    );

    expect(screen.getByText("We are ready, go ahead.")).toBeInTheDocument();
    expect(screen.queryByText(/speed|whispers|short pause/i)).not.toBeInTheDocument();
  });

  it("does not render an empty say box for control-only content", () => {
    const { container } = render(
      <SmartText text="[[e:say]][speed 1.1] [long pause][[/e:say]]" />,
    );

    expect(container).toBeEmptyDOMElement();
  });
});
