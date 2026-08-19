/** @vitest-environment jsdom */

import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The Chats agent picker offered the whole instance roster while the results
 * beside it were scoped to one Project, so picking an agent from elsewhere
 * returned nothing and explained nothing (#436).
 *
 * The Project filter itself belongs to useProjectScopedAgents and is covered in
 * project-links.test.ts; what is tested here is what this component owns -- how
 * the scoped set becomes the option list, the cases where showing only that set
 * would strand the operator, and the mapping between the picker's "all agents"
 * row and the empty string the URL uses for it.
 */

const state = vi.hoisted(() => ({
  projectAgents: ["support"],
}));

vi.mock("@/hooks/useProjectLinks", () => ({
  useProjectScopedAgents: (agents: Array<{ id: string }>) =>
    agents.filter((agent) => state.projectAgents.includes(agent.id)),
}));

vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [
    { id: "main", name: "Main", isDefault: true },
    { id: "support", name: "Support", isDefault: false },
    { id: "billing", name: "Billing", isDefault: false },
  ],
}));

import { ChatAgentFilter } from "@/components/search/ChatAgentFilter";

/** Open the picker. Before it opens the trigger is the only button on screen. */
function openPicker() {
  fireEvent.click(screen.getByRole("button"));
}

/**
 * The agents offered, in order. Each agent row carries an avatar labelled with
 * the agent's name; the "All agents" row has an icon instead, so this reads the
 * agent options specifically.
 */
function agentOptions(): string[] {
  const panel = screen.getByRole("dialog");
  return within(panel)
    .getAllByRole("img")
    .map((img) => img.getAttribute("alt") ?? "");
}

beforeEach(() => {
  state.projectAgents = ["support"];
});

describe("Chats agent filter", () => {
  it("offers only the agents in the current Project", () => {
    render(<ChatAgentFilter value="" onChange={vi.fn()} />);
    openPicker();

    expect(agentOptions()).toEqual(["Support"]);
  });

  it("keeps an out-of-Project selection visible so it can be cleared", () => {
    render(<ChatAgentFilter value="billing" onChange={vi.fn()} />);

    expect(screen.getByRole("button", { name: "Billing" })).toBeInTheDocument();
    openPicker();
    expect(agentOptions()).toEqual(["Support", "Billing"]);
  });

  it("does not duplicate a selection that is already in the Project", () => {
    render(<ChatAgentFilter value="support" onChange={vi.fn()} />);
    openPicker();

    expect(agentOptions()).toEqual(["Support"]);
  });

  it("shows the whole roster under an All-projects scope", () => {
    render(<ChatAgentFilter value="" onChange={vi.fn()} allProjects />);
    openPicker();

    expect(agentOptions()).toEqual(["Main", "Support", "Billing"]);
  });

  it("renders nothing rather than an empty picker when the Project has no agents", () => {
    state.projectAgents = [];
    const { container } = render(<ChatAgentFilter value="" onChange={vi.fn()} />);

    expect(container).toBeEmptyDOMElement();
  });

  it("still renders for an out-of-Project selection in an otherwise empty Project", () => {
    state.projectAgents = [];
    render(<ChatAgentFilter value="billing" onChange={vi.fn()} />);
    openPicker();

    expect(agentOptions()).toEqual(["Billing"]);
  });

  it("reports the empty string, not the picker's sentinel, for All agents", () => {
    const onChange = vi.fn();
    render(<ChatAgentFilter value="support" onChange={onChange} />);
    openPicker();

    const panel = screen.getByRole("dialog");
    fireEvent.click(within(panel).getByText("All agents"));

    expect(onChange).toHaveBeenCalledWith("");
  });

  it("reports the agent id when an agent is picked", () => {
    const onChange = vi.fn();
    render(<ChatAgentFilter value="" onChange={onChange} />);
    openPicker();

    const panel = screen.getByRole("dialog");
    fireEvent.click(within(panel).getByText("Support"));

    expect(onChange).toHaveBeenCalledWith("support");
  });
});
