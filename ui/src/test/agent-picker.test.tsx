/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentPicker } from "@/components/AgentPicker";
import type { AgentEntry } from "@/monitors/agents";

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

  it("finds an agent by its id as well as its name, in any case", () => {
    // An agent's name is its contact card's, and the line under it is its
    // profile or its model, so neither need hold the id it is known by. The
    // search read only those two, so in Add member an agent named on its card
    // could not be found by its id ("general"). The id is searched now too.
    const agents: AgentEntry[] = [
      { id: "general", name: "Atlas", model: "claude-sonnet-4-5", isDefault: false, sessions: { count: 0 } },
      { id: "counsel", name: "General Counsel", model: "gpt-5", isDefault: false, sessions: { count: 0 } },
      { id: "scout", name: "Scout", model: "gpt-5", isDefault: false, sessions: { count: 0 } },
    ];
    render(<AgentPicker agents={agents} value="" onChange={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Choose an agent" }));
    const search = screen.getByLabelText("Search agents");

    for (const query of ["general", "General", "GEN"]) {
      fireEvent.change(search, { target: { value: query } });
      expect(screen.getByText("Atlas"), query).toBeInTheDocument();
      expect(screen.getByText("General Counsel"), query).toBeInTheDocument();
      expect(screen.queryByText("Scout"), query).not.toBeInTheDocument();
    }
  });
});
