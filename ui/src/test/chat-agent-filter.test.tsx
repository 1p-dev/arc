/** @vitest-environment jsdom */

import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The Chats agent picker offered the whole instance roster while the results
 * beside it were scoped to one Project, so picking an agent from elsewhere
 * returned nothing and explained nothing (#436).
 *
 * The Project filter itself belongs to useProjectScopedAgents and is covered in
 * project-links.test.ts; what is tested here is what this component owns -- how
 * the scoped set becomes the option list, and the cases where showing only that
 * set would strand the operator.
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

function optionLabels(): string[] {
  return [...screen.getByRole("combobox").querySelectorAll("option")].map(
    (option) => option.textContent ?? "",
  );
}

beforeEach(() => {
  state.projectAgents = ["support"];
});

describe("Chats agent filter", () => {
  it("offers only the agents in the current Project", () => {
    render(<ChatAgentFilter value="" onChange={vi.fn()} />);

    expect(optionLabels()).toEqual(["All agents", "Support"]);
  });

  it("keeps an out-of-Project selection visible so it can be cleared", () => {
    render(<ChatAgentFilter value="billing" onChange={vi.fn()} />);

    expect(optionLabels()).toEqual(["All agents", "Support", "Billing"]);
    expect(screen.getByRole("combobox")).toHaveValue("billing");
  });

  it("does not duplicate a selection that is already in the Project", () => {
    render(<ChatAgentFilter value="support" onChange={vi.fn()} />);

    expect(optionLabels()).toEqual(["All agents", "Support"]);
  });

  it("shows the whole roster under an All-projects scope", () => {
    render(<ChatAgentFilter value="" onChange={vi.fn()} allProjects />);

    expect(optionLabels()).toEqual(["All agents", "Main", "Support", "Billing"]);
  });

  it("renders nothing rather than an empty picker when the Project has no agents", () => {
    state.projectAgents = [];
    const { container } = render(<ChatAgentFilter value="" onChange={vi.fn()} />);

    expect(container).toBeEmptyDOMElement();
  });

  it("still renders for an out-of-Project selection in an otherwise empty Project", () => {
    state.projectAgents = [];
    render(<ChatAgentFilter value="billing" onChange={vi.fn()} />);

    expect(optionLabels()).toEqual(["All agents", "Billing"]);
  });
});
