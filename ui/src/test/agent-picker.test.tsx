/** @vitest-environment jsdom */

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentPicker } from "@/components/AgentPicker";

afterEach(cleanup);

describe("AgentPicker", () => {
  it("names its trigger when nothing is chosen yet", () => {
    // An unset picker holds "" rather than undefined. With `??` that reached
    // the trigger as both the visible text and the aria-label, so the control
    // was a button with no name in the accessibility tree (WCAG 4.1.2) and a
    // blank box on screen. Found in a real browser, not here, which is why
    // this case exists.
    render(<AgentPicker agents={[]} value="" onChange={vi.fn()} placeholder="Choose an agent" />);

    expect(screen.getByRole("button", { name: "Choose an agent" })).toBeVisible();
  });

  it("renders without a value or special option", () => {
    render(
      <AgentPicker
        agents={[]}
        onChange={vi.fn()}
        includeAllTrusted
        trigger={<button type="button">Add agent</button>}
      />,
    );

    expect(screen.getByRole("button", { name: "Add agent" })).toBeVisible();
  });
});
