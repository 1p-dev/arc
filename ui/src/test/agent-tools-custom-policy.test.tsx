/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const originalScrollIntoView = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");

const state = vi.hoisted(() => ({
  setAgentTools: vi.fn(async () => ({})),
  clearAgentTools: vi.fn(async () => {}),
  refetch: vi.fn(async () => {}),
}));

vi.mock("@/monitors/hooks", () => ({
  useAgentTools: () => ({
    state: {
      agentId: "scout",
      stored: false,
      policySource: "agent-config",
      group: null,
      alsoAllow: ["context_search", "web_search", "web_fetch", "tools_load", "teammate"],
      deny: [],
      resolved: {
        profile: "minimal",
        alsoAllow: ["context_search", "web_search", "web_fetch", "tools_load", "teammate"],
      },
      current: {
        profile: "minimal",
        alsoAllow: ["context_search", "web_search", "web_fetch"],
      },
    },
    loading: false,
    error: null,
    refetch: state.refetch,
  }),
  useToolCatalogue: () => ({
    catalogue: {
      groups: [
        {
          id: "worker",
          label: "Worker",
          description: "Executes domain work.",
          template: { profile: "coding", alsoAllow: ["teammate", "tools_load"] },
        },
      ],
      tools: [
        { name: "context_search", label: null, description: "Search context", source: "plugin" },
        { name: "web_search", label: null, description: "Search the web", source: "player-one" },
        { name: "web_fetch", label: null, description: "Fetch a page", source: "player-one" },
        { name: "teammate", label: null, description: "Message an agent", source: "player-one" },
        { name: "tools_load", label: null, description: "Load tools", source: "plugin" },
      ],
    },
    loading: false,
    error: null,
  }),
  setAgentTools: state.setAgentTools,
  clearAgentTools: state.clearAgentTools,
  // #658: the panel's stale-name dialog reads these from the same module.
  previewStaleToolName: vi.fn(),
  removeStaleToolName: vi.fn(),
}));

import { AgentToolsTab } from "@/components/agent-tools/AgentToolsTab";

beforeEach(() => {
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    value: vi.fn(),
  });
  state.setAgentTools.mockClear();
  state.clearAgentTools.mockClear();
  state.refetch.mockClear();
});

afterEach(() => {
  cleanup();
  if (originalScrollIntoView) {
    Object.defineProperty(Element.prototype, "scrollIntoView", originalScrollIntoView);
  } else {
    Reflect.deleteProperty(Element.prototype, "scrollIntoView");
  }
});

describe("Agent Tools custom-policy authority", () => {
  it("shows the actual restricted policy without inferring Worker", () => {
    render(<AgentToolsTab agentId="scout" agentLabel="Custom Policy Agent" />);

    expect(screen.getByRole("combobox", { name: "Tool group" })).toHaveTextContent(
      "Custom tools",
    );
    expect(screen.getByText("minimal")).toBeInTheDocument();
    expect(screen.getByText("custom tools")).toBeInTheDocument();
    expect(screen.queryByText("role default")).not.toBeInTheDocument();
    for (const name of ["context_search", "web_search", "web_fetch", "tools_load", "teammate"]) {
      expect(screen.getAllByText(name).length).toBeGreaterThan(0);
      expect(screen.queryByRole("button", { name: `Remove ${name}` })).not.toBeInTheDocument();
    }
    expect(screen.getByRole("button", { name: "Add" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Remove" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(screen.getByRole("button", { name: /Revert to role default/ })).toBeDisabled();
  });

  it("requires confirmation before replacing the custom policy with Worker", async () => {
    render(<AgentToolsTab agentId="scout" agentLabel="Custom Policy Agent" />);

    const group = screen.getByRole("combobox", { name: "Tool group" });
    fireEvent.keyDown(group, { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("option", { name: "Worker" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(
      await screen.findByRole("alertdialog", {
        name: "Replace this agent's custom tools?",
      }),
    ).toBeInTheDocument();
    expect(state.setAgentTools).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Replace tools" }));

    await waitFor(() => {
      expect(state.setAgentTools).toHaveBeenCalledWith(expect.anything(), "scout", {
        group: "worker",
        alsoAllow: [],
        deny: [],
        replaceAgentPolicy: true,
      });
    });
  });
});

describe("the agent's Tools section", () => {
  it("has the page's section header, the shared search and the sources as a segmented control, with no card", () => {
    render(<AgentToolsTab agentId="scout" agentLabel="Scout" />);

    const section = screen.getByTestId("agent-tools");
    const heading = within(section).getByRole("heading", { level: 2, name: "Tools" });
    const header = heading.closest("header")!;
    expect(header.querySelector("[data-section-count]")?.textContent).toMatch(/^\d+ of \d+ loaded$/);
    expect(header).toHaveTextContent("This agent has its own restricted tool setup.");
    expect(within(section).getByRole("heading", { level: 3, name: "Available tools" })).toBeInTheDocument();

    const toolbar = screen.getByTestId("agent-tools-toolbar");
    const search = within(toolbar).getByRole("searchbox", { name: "Search tools" });
    expect(search.closest("[data-shell-search-field]")).not.toBeNull();
    const sources = within(toolbar).getByRole("group", { name: "Show tools from" });
    expect(sources.className).toContain("bg-muted");

    fireEvent.change(search, { target: { value: "web" } });
    const chips = screen.getByTestId("effective-tool-chips");
    expect(within(chips).getByText("web_search")).toBeInTheDocument();
    expect(within(chips).queryByText("teammate")).not.toBeInTheDocument();
    expect(within(toolbar).getByText(/^\d+ results?$/)).toBeInTheDocument();

    // No card holds the section; the chips' recessed track is the one surface.
    for (let node: HTMLElement | null = section; node; node = node.parentElement) {
      expect(node.className).not.toMatch(/shadow-surface|bg-card/);
    }
    expect(chips.parentElement?.closest(".bg-card, .shadow-surface, .bg-sidebar")).toBeNull();
  });
});
