/** @vitest-environment jsdom */

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hooks = vi.hoisted(() => ({
  agentTools: {
    state: null as null,
    loading: false,
    error: null as string | null,
  },
  catalogue: {
    catalogue: null as null,
    loading: false,
    error: null as string | null,
  },
}));

vi.mock("@/monitors/hooks", () => ({
  useAgentTools: () => ({ ...hooks.agentTools, refetch: vi.fn() }),
  useToolCatalogue: () => hooks.catalogue,
  setAgentTools: vi.fn(),
  clearAgentTools: vi.fn(),
  // #658: the panel's stale-name dialog reads these from the same module.
  previewStaleToolName: vi.fn(),
  removeStaleToolName: vi.fn(),
}));

import { AgentToolsTab } from "@/components/agent-tools/AgentToolsTab";

describe("Agent Tools loading states", () => {
  beforeEach(() => {
    hooks.agentTools.state = null;
    hooks.agentTools.loading = false;
    hooks.agentTools.error = null;
    hooks.catalogue.catalogue = null;
    hooks.catalogue.loading = false;
    hooks.catalogue.error = null;
  });

  afterEach(cleanup);

  it("shows the agent request failure instead of an endless spinner", () => {
    hooks.agentTools.error = "Agent not found. It may have been deleted.";

    render(<AgentToolsTab agentId="deleted-agent" />);

    expect(screen.getByRole("status")).toHaveTextContent(
      "Agent not found. It may have been deleted.",
    );
    expect(screen.queryByText("Loading tool configuration")).not.toBeInTheDocument();
  });

  it("shows the catalogue request failure instead of an endless spinner", () => {
    hooks.catalogue.error = "Could not load the tool catalogue.";

    render(<AgentToolsTab agentId="main" />);

    expect(screen.getByRole("status")).toHaveTextContent(
      "Could not load the tool catalogue.",
    );
    expect(screen.queryByText("Loading tool configuration")).not.toBeInTheDocument();
  });

  it("uses an unavailable state when requests finish without data or an error", () => {
    render(<AgentToolsTab agentId="main" />);

    expect(screen.getByRole("status")).toHaveTextContent("Tool configuration is unavailable.");
    expect(screen.queryByText("Loading tool configuration")).not.toBeInTheDocument();
  });
});
